import { runRaw } from '@/test/runtime.ts';
import { Cause, Effect, Exit, Layer, Predicate, Schema } from 'effect';
import { WebCrypto } from 'effect/crypto';
import { JoseError } from 'effect/jose';
import { createHmac } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import type { RawJwk } from './jwks.server.ts';
import type { KeyResolver, VerifiedLogoutClaims } from './logout-token.server.ts';

import {
  assertLogoutTokenHeader,
  BACKCHANNEL_LOGOUT_EVENT,
  GLOBAL_TOKEN_REVOCATION_TYPE,
  JwksUnavailableError,
  LogoutTokenError,
  makeKeyResolver,
  MAX_LOGOUT_TOKEN_LENGTH,
  MAX_LOGOUT_TOKEN_SEGMENT_LENGTH,
  verifyAuth0LogoutToken,
  verifyOktaRevocationToken,
} from './logout-token.server.ts';

/**
 * Characterisation of the logout-token verifier, written against the `jose` implementation and kept
 * unchanged through the move to `effect/jose`. It pins what the two verifiers accept and reject,
 * and the `reason` of each rejection.
 *
 * Only the key-set adapter below ({@link keysOf} and {@link spyKeys}) knows how a key resolver is
 * represented; everything else goes through the exported verify functions.
 */
const auth0Issuer = 'https://tenant.auth0.com/';
const oktaIssuer = 'https://example.okta.com';
const clientId = 'client-id';
const endpointUrl = 'https://dashboard.example/api/auth/okta/global-token-revocation';
const now = new Date('2026-10-26T12:00:00Z');
const t = Math.floor(now.getTime() / 1000);

const isLogoutTokenError = Schema.is(LogoutTokenError);

/**
 * JSON-valued test payload dictionary allowing omitted keys via `undefined`.
 */
type JsonBag = Record<string, Schema.Json | undefined>;

/**
 * What a verification ended with, in a form that compares with `toEqual`.
 */
type Outcome =
  | { readonly ok: true; readonly claims: VerifiedLogoutClaims }
  | { readonly ok: false; readonly error: string };

/**
 * The resolver representation of a key set.
 */
type Keys = KeyResolver;

/**
 * Builds a resolver over a local key set.
 */
function keysOf(keys: ReadonlyArray<RawJwk>): Promise<Keys> {
  return runRaw(makeKeyResolver(keys), Layer.empty);
}

/**
 * Wraps a resolver and counts how often it is asked for a key, and with which key id.
 */
function spyKeys(inner: Keys) {
  const seen: Array<string | undefined> = [];

  return {
    keys: {
      resolve: (selection) => {
        seen.push(selection.kid);

        return inner.resolve(selection);
      },
    } satisfies Keys,
    calls: (): ReadonlyArray<string | undefined> => seen,
  };
}

/**
 * A resolver that fails the way the remote key set does when keys cannot be loaded.
 */
function unavailableKeys(): Keys {
  return {
    resolve: () =>
      Effect.fail(
        new JoseError.JoseError({
          reason: new JoseError.KeySetUnavailable({
            description: 'jwks_unavailable',
            cause: new JwksUnavailableError({ detail: null }),
          }),
        }),
      ),
  };
}

/**
 * A resolver that fails with a key problem other than an unavailable key set.
 */
function brokenKeys(description: string): Keys {
  return {
    resolve: () =>
      Effect.fail(new JoseError.JoseError({ reason: new JoseError.InvalidKey({ description }) })),
  };
}

/**
 * Splits a valid 3-segment compact JWS into its three parts.
 */
function splitCompactToken(value: string): [string, string, string] {
  const parts = value.split('.');
  return [parts[0] ?? '', parts[1] ?? '', parts[2] ?? ''];
}

let rsa: CryptoKeyPair;
let other: CryptoKeyPair;
let small: CryptoKeyPair;
let ec: CryptoKeyPair;
let publicJwk: RawJwk;
let privateJwk: RawJwk;
let goodKeys: Keys;

/**
 * Generates an RS256 key pair.
 */
function generateRsa(modulusLength: number): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );
}

/**
 * Base64url-encodes JSON or text.
 */
function b64u(value: unknown): string {
  return Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString(
    'base64url',
  );
}

type TokenParts = {
  readonly header?: JsonBag;
  readonly claims?: JsonBag;
  readonly key?: CryptoKey;
  /**
   * Replaces the encoded header, payload or signature segment.
   */
  readonly rawHeader?: string;
  readonly rawPayload?: string;
  readonly rawSignature?: string;
};

/**
 * Signs a compact JWT; any segment can be replaced by raw text.
 */
async function token(parts: TokenParts = {}): Promise<string> {
  const header =
    parts.rawHeader ?? b64u({ alg: 'RS256', typ: 'JWT', kid: 'key-1', ...parts.header });
  const payload = parts.rawPayload ?? b64u(parts.claims ?? auth0Claims());
  const input = `${header}.${payload}`;
  if (parts.rawSignature !== undefined) {
    return `${input}.${parts.rawSignature}`;
  }

  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    parts.key ?? rsa.privateKey,
    new TextEncoder().encode(input),
  );
  return `${input}.${Buffer.from(signature).toString('base64url')}`;
}

/**
 * Valid Auth0 logout token claims.
 */
function auth0Claims(overrides: JsonBag = {}) {
  return {
    iss: auth0Issuer,
    aud: clientId,
    iat: t,
    exp: t + 120,
    jti: 'jti-1',
    sub: 'auth0|1',
    sid: 'sid-1',
    events: { [BACKCHANNEL_LOGOUT_EVENT]: {} },
    ...overrides,
  };
}

/**
 * Valid Okta revocation token claims.
 */
function oktaClaims(overrides: JsonBag = {}) {
  return {
    iss: oktaIssuer,
    aud: endpointUrl,
    sub: clientId,
    iat: t,
    nbf: t - 300,
    exp: t + 300,
    jti: 'jti-1',
    ...overrides,
  };
}

/**
 * Pads the claims with a filler so the encoded payload has exactly `length` characters.
 */
function claimsOfEncodedLength(length: number) {
  const bytes = (length / 4) * 3;
  const base = Buffer.byteLength(JSON.stringify({ ...auth0Claims(), pad: '' }));
  return auth0Claims({ pad: 'x'.repeat(bytes - base) });
}

/**
 * Checks only the shape rules of a token, which run before any parsing or key lookup.
 */
async function headerCheck(value: string): Promise<string> {
  const exit = await runRaw(Effect.exit(assertLogoutTokenHeader(value, 'auth0')), Layer.empty);
  if (Exit.isSuccess(exit)) {
    return 'accepted';
  }

  const error = Cause.squash(exit.cause);
  return isLogoutTokenError(error) ? error.reason : 'failed';
}

/**
 * A header segment of exactly `length` characters that still decodes to a valid RS256 header.
 */
function headerOfEncodedLength(length: number): string {
  const base = Buffer.byteLength(JSON.stringify({ alg: 'RS256', typ: 'JWT', pad: '' }));
  return b64u(
    JSON.stringify({ alg: 'RS256', typ: 'JWT', pad: 'x'.repeat((length / 4) * 3 - base) }),
  );
}

/**
 * Runs a verification and reduces its end to an outcome.
 */
async function run(
  kind: 'auth0' | 'okta',
  value: string,
  getKey: Keys = goodKeys,
): Promise<Outcome> {
  const effect =
    kind === 'auth0'
      ? verifyAuth0LogoutToken({ token: value, issuer: auth0Issuer, clientId, keys: getKey, now })
      : verifyOktaRevocationToken({
          token: value,
          issuer: oktaIssuer,
          endpointUrl,
          clientId,
          keys: getKey,
          now,
        });
  const exit = await runRaw(Effect.exit(effect), Layer.empty);
  if (Exit.isSuccess(exit)) {
    return { ok: true, claims: exit.value };
  }

  const error = Cause.squash(exit.cause);
  if (isLogoutTokenError(error)) {
    return { ok: false, error: error.reason };
  }

  const tag =
    Predicate.isObject(error) && '_tag' in error && typeof error._tag === 'string'
      ? error._tag
      : 'unexpected';
  return { ok: false, error: tag };
}

const rejected = (error: string): Outcome => ({ ok: false, error });
const auth0 = (value: string, getKey?: Keys) => run('auth0', value, getKey);
const okta = (value: string, getKey?: Keys) => run('okta', value, getKey);
const oktaHeader = { typ: GLOBAL_TOKEN_REVOCATION_TYPE };

const withAuth0Exp = async (exp: Schema.Json | undefined) =>
  auth0(await token({ claims: auth0Claims({ exp }) }));
const withAuth0Nbf = async (nbf: Schema.Json | undefined) =>
  auth0(await token({ claims: auth0Claims({ nbf }) }));
const withAuth0Iat = async (iat: Schema.Json | undefined, exp = t + 120) =>
  auth0(await token({ claims: auth0Claims({ iat, exp }) }));
const withOktaIat = async (iat: Schema.Json | undefined) =>
  okta(await token({ header: oktaHeader, claims: oktaClaims({ iat }) }));

beforeAll(async () => {
  [rsa, other, small, ec] = await Promise.all([
    generateRsa(2048),
    generateRsa(2048),
    generateRsa(1024),
    crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']),
  ]);
  publicJwk = {
    ...(await crypto.subtle.exportKey('jwk', rsa.publicKey)),
    kid: 'key-1',
    alg: 'RS256',
    use: 'sig',
  };
  privateJwk = {
    ...(await crypto.subtle.exportKey('jwk', rsa.privateKey)),
    kid: 'key-1',
    alg: 'RS256',
    use: 'sig',
  };
  goodKeys = await keysOf([publicJwk]);
});

describe('token length bound', () => {
  it('exports the bounds', () => {
    expect([MAX_LOGOUT_TOKEN_LENGTH, MAX_LOGOUT_TOKEN_SEGMENT_LENGTH]).toEqual([8192, 4096]);
  });

  it('accepts a token of 8192 characters for parsing and rejects one of 8193', async () => {
    const header = headerOfEncodedLength(4096);
    expect(header).toHaveLength(4096);
    const atLimit = `${header}.e30.${'A'.repeat(MAX_LOGOUT_TOKEN_LENGTH - header.length - '.e30.'.length)}`;
    expect(atLimit).toHaveLength(8192);
    expect(await headerCheck(atLimit)).toBe('accepted');
    expect(await headerCheck(`${atLimit}A`)).toBe('verification_failed');
  });

  it('rejects a segment of 4097 characters even when the token is short', async () => {
    const header = headerOfEncodedLength(4096 + 4);
    expect(header.length).toBeGreaterThan(4096);
    expect(await headerCheck(`${header}.e30.AAAA`)).toBe('verification_failed');
    expect(await headerCheck(`${headerOfEncodedLength(4096)}.${'A'.repeat(4097)}.AAAA`)).toBe(
      'verification_failed',
    );
  });

  it('verifies a signed token whose payload has 4096 characters and rejects one with more', async () => {
    const full = await token({ claims: claimsOfEncodedLength(4096) });
    const over = await token({ claims: claimsOfEncodedLength(4100) });

    expect(full.split('.')[1]).toHaveLength(4096);
    expect((await auth0(full)).ok).toBe(true);
    expect(over.split('.')[1]?.length).toBeGreaterThan(4096);
    expect(await auth0(over)).toEqual(rejected('verification_failed'));
  });

  it('rejects an oversized token before it reaches the key resolver, for both providers', async () => {
    const spy = spyKeys(goodKeys);
    const huge = `${b64u({ alg: 'RS256', typ: 'JWT' })}.${'A'.repeat(MAX_LOGOUT_TOKEN_LENGTH)}.AAAA`;
    expect(await auth0(huge, spy.keys)).toEqual(rejected('verification_failed'));
    expect(await okta(huge, spy.keys)).toEqual(rejected('verification_failed'));
    expect(spy.calls()).toEqual([]);
  });
});

describe('algorithm allow-list', () => {
  it('accepts RS256 only', async () => {
    expect((await auth0(await token())).ok).toBe(true);
  });

  it.each([
    ['RS384'],
    ['RS512'],
    ['PS256'],
    ['ES256'],
    ['EdDSA'],
    ['HS512'],
    ['rs256'],
    ['none'],
    [''],
  ])('rejects alg %j before any key lookup', async (alg) => {
    const spy = spyKeys(goodKeys);
    expect(await auth0(await token({ header: { alg } }), spy.keys)).toEqual(
      rejected('invalid_alg'),
    );
    expect(
      await okta(await token({ header: { alg, ...oktaHeader }, claims: oktaClaims() }), spy.keys),
    ).toEqual(rejected('invalid_alg'));
    expect(spy.calls()).toEqual([]);
  });

  it('rejects a missing alg and a non-string alg', async () => {
    expect(await auth0(await token({ rawHeader: b64u({ typ: 'JWT', kid: 'key-1' }) }))).toEqual(
      rejected('invalid_alg'),
    );
    expect(await auth0(await token({ header: { alg: 256 } }))).toEqual(rejected('invalid_alg'));
    expect(await auth0(await token({ header: { alg: ['RS256'] } }))).toEqual(
      rejected('invalid_alg'),
    );
  });

  it('rejects an HS256 token signed with the public key as the shared secret', async () => {
    const spki = Buffer.from(await crypto.subtle.exportKey('spki', rsa.publicKey));
    const pem = `-----BEGIN PUBLIC KEY-----\n${spki.toString('base64')}\n-----END PUBLIC KEY-----\n`;
    const secrets = [spki, Buffer.from(pem), Buffer.from(String(publicJwk.n), 'base64url')];
    const results = await Promise.all(
      secrets.map(async (secret) => {
        const input = `${b64u({ alg: 'HS256', typ: 'JWT', kid: 'key-1' })}.${b64u(auth0Claims())}`;
        const signed = `${input}.${createHmac('sha256', secret).update(input).digest('base64url')}`;
        const spy = spyKeys(goodKeys);
        const outcome = await auth0(signed, spy.keys);
        return { outcome, calls: spy.calls() };
      }),
    );
    expect(results).toEqual(secrets.map(() => ({ outcome: rejected('invalid_alg'), calls: [] })));
  });
});

describe('typ rules', () => {
  it.each([[undefined], ['JWT'], ['jwt'], ['logout+jwt'], ['Logout+JWT']])(
    'accepts an Auth0 typ of %j',
    async (typ) => {
      expect((await auth0(await token({ header: { typ } }))).ok).toBe(true);
    },
  );

  it.each([
    ['at+jwt'],
    [''],
    [null],
    [0],
    [['JWT']],
    ['global-token-revocation+jwt'],
    ['JWT '],
    ['application/jwt'],
  ])('rejects an Auth0 typ of %j', async (typ) => {
    expect(await auth0(await token({ header: { typ } }))).toEqual(rejected('invalid_typ'));
  });

  it.each([[GLOBAL_TOKEN_REVOCATION_TYPE], ['Global-Token-Revocation+JWT']])(
    'accepts an Okta typ of %j',
    async (typ) => {
      expect((await okta(await token({ header: { typ }, claims: oktaClaims() }))).ok).toBe(true);
    },
  );

  it.each([
    [undefined],
    ['JWT'],
    ['logout+jwt'],
    [''],
    [null],
    [7],
    ['global-token-revocation+jwt '],
  ])('rejects an Okta typ of %j', async (typ) => {
    expect(await okta(await token({ header: { typ }, claims: oktaClaims() }))).toEqual(
      rejected('invalid_typ'),
    );
  });
});

describe('malformed tokens', () => {
  it('rejects tokens that are not three base64url segments of JSON, without a key lookup', async () => {
    const [validAuth0, validOkta] = await Promise.all([
      token(),
      token({ header: oktaHeader, claims: oktaClaims() }),
    ]);
    const results = await Promise.all(
      (
        [
          ['auth0', validAuth0],
          ['okta', validOkta],
        ] as const
      ).map(async ([kind, valid]) => {
        const spy = spyKeys(goodKeys);
        const [header, payload, signature] = splitCompactToken(valid);
        const cases = [
          '',
          'not-a-jwt',
          'a.b',
          `${header}.${payload}`,
          `${valid}.extra`,
          `${valid}.extra.more`,
          `${header}.${payload}.${signature}.`,
          `%%%.${payload}.${signature}`,
          `${b64u('not json')}.${payload}.${signature}`,
          `${b64u('[]')}.${payload}.${signature}`,
          `${b64u('"RS256"')}.${payload}.${signature}`,
          `${b64u('null')}.${payload}.${signature}`,
          `.${payload}.${signature}`,
        ];
        const outcomes = await Promise.all(
          cases.map(async (value) => ({
            case: `${kind} ${JSON.stringify(value.slice(0, 40))}`,
            outcome: await run(kind, value, spy.keys),
          })),
        );
        return { outcomes, calls: spy.calls() };
      }),
    );
    for (const entry of results) {
      expect(entry.outcomes.map((item) => item.outcome)).toEqual(
        entry.outcomes.map(() => rejected('verification_failed')),
      );
      expect(entry.calls).toEqual([]);
    }
  });

  it('rejects a validly signed token whose payload is not a JSON object', async () => {
    const rawPayloads = [b64u('not json'), b64u('[]'), b64u('"text"'), b64u('null'), b64u('1'), ''];
    const outcomes = await Promise.all(
      rawPayloads.map(async (rawPayload) => auth0(await token({ rawPayload }))),
    );
    expect(outcomes).toEqual(rawPayloads.map(() => rejected('verification_failed')));
  });

  it('rejects a payload with invalid UTF-8 even when signed', async () => {
    const rawPayload = Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]).toString(
      'base64url',
    );
    expect(await auth0(await token({ rawPayload }))).toEqual(rejected('verification_failed'));
  });

  it('rejects an empty, truncated, extended, bit-flipped or foreign signature', async () => {
    const valid = await token();
    const [header, payload, signature] = splitCompactToken(valid);
    const flipped = Buffer.from(signature, 'base64url');
    flipped[0] = (flipped[0] ?? 0) ^ 0x01;
    const cases = [
      '',
      signature.slice(0, -4),
      signature.slice(0, 100),
      `${signature}AAAA`,
      flipped.toString('base64url'),
      Buffer.alloc(256).toString('base64url'),
      '!!!!',
    ];
    const outcomes = await Promise.all(
      cases.map((rawSignature) => auth0(`${header}.${payload}.${rawSignature}`)),
    );
    expect(outcomes).toEqual(cases.map(() => rejected('verification_failed')));

    expect(await auth0(await token({ key: other.privateKey }))).toEqual(
      rejected('verification_failed'),
    );
  });

  it('rejects a payload that was changed after signing', async () => {
    const [header, , signature] = splitCompactToken(await token());
    expect(await auth0(`${header}.${b64u(auth0Claims({ sid: 'other' }))}.${signature}`)).toEqual(
      rejected('verification_failed'),
    );
  });

  it('rejects critical header parameters', async () => {
    const crits: Array<Schema.Json> = [['exp'], ['b64'], ['unknown'], [], 'exp', [1]];
    const outcomes = await Promise.all(
      crits.map(async (crit) => auth0(await token({ header: { crit } }))),
    );
    expect(outcomes).toEqual(crits.map(() => rejected('verification_failed')));
  });

  it('rejects an unencoded payload', async () => {
    expect(await auth0(await token({ header: { b64: false, crit: ['b64'] } }))).toEqual(
      rejected('verification_failed'),
    );
  });

  it('never trusts a key, key id or URL embedded in the token header', async () => {
    const attacker = await generateRsa(2048);
    const exportedAttacker = await crypto.subtle.exportKey('jwk', attacker.publicKey);
    const attackerJwk: Schema.JsonObject = {
      kty: exportedAttacker.kty ?? 'RSA',
      n: exportedAttacker.n ?? '',
      e: exportedAttacker.e ?? '',
      kid: 'key-1',
    };
    const headers: Array<JsonBag> = [
      { jwk: attackerJwk },
      { jku: 'https://evil.example/jwks.json' },
      { x5u: 'https://evil.example/cert.pem' },
      { x5c: ['AAAA'] },
      { jwk: attackerJwk, jku: 'https://evil.example/jwks.json', kid: 'attacker' },
    ];
    const outcomes = await Promise.all(
      headers.map(async (header) => {
        const spy = spyKeys(goodKeys);
        return auth0(await token({ header, key: attacker.privateKey }), spy.keys);
      }),
    );
    expect(outcomes).toEqual(headers.map(() => rejected('verification_failed')));
  });

  it('ignores harmless extra header parameters', async () => {
    expect(
      (
        await auth0(
          await token({ header: { cty: 'JWT', extra: [1, { a: 2 }], 'x-note': 'hello' } }),
        )
      ).ok,
    ).toBe(true);
    expect(
      (await auth0(await token({ header: { jku: 'https://evil.example/jwks.json' } }))).ok,
    ).toBe(true);
  });
});

describe('key selection', () => {
  it('asks the resolver once, after the token parsed, with the key id of the header', async () => {
    const spy = spyKeys(goodKeys);
    expect((await auth0(await token(), spy.keys)).ok).toBe(true);
    expect(spy.calls()).toEqual(['key-1']);
  });

  it('accepts a token without a key id when exactly one key fits', async () => {
    expect((await auth0(await token({ rawHeader: b64u({ alg: 'RS256', typ: 'JWT' }) }))).ok).toBe(
      true,
    );
  });

  it('rejects a token without a key id when several keys fit', async () => {
    const twin = { ...publicJwk, kid: 'key-2' };
    expect(
      await auth0(
        await token({ rawHeader: b64u({ alg: 'RS256', typ: 'JWT' }) }),
        await keysOf([publicJwk, twin]),
      ),
    ).toEqual(rejected('verification_failed'));
  });

  it('picks the key with the matching key id among several', async () => {
    const twin = {
      ...(await crypto.subtle.exportKey('jwk', other.publicKey)),
      kid: 'key-2',
      alg: 'RS256',
    };
    expect((await auth0(await token(), await keysOf([twin, publicJwk]))).ok).toBe(true);
    expect(
      (await auth0(await token({ header: { kid: 'key-2' } }), await keysOf([twin, publicJwk]))).ok,
    ).toBe(false);
  });

  it('rejects an unknown key id and a key id of the wrong type', async () => {
    expect(await auth0(await token({ header: { kid: 'unknown' } }))).toEqual(
      rejected('verification_failed'),
    );
    expect(await auth0(await token({ header: { kid: 'KEY-1' } }))).toEqual(
      rejected('verification_failed'),
    );
    expect(await auth0(await token({ header: { kid: 1 } }))).toEqual(
      rejected('verification_failed'),
    );
    expect(await auth0(await token({ header: { kid: null } }))).toEqual(
      rejected('verification_failed'),
    );
  });

  it('rejects two keys with the same key id', async () => {
    const twin = {
      ...(await crypto.subtle.exportKey('jwk', other.publicKey)),
      kid: 'key-1',
      alg: 'RS256',
    };
    expect(await auth0(await token(), await keysOf([publicJwk, twin]))).toEqual(
      rejected('verification_failed'),
    );
    expect(await auth0(await token(), await keysOf([twin, publicJwk]))).toEqual(
      rejected('verification_failed'),
    );
  });

  it('accepts a key without alg, use or key_ops', async () => {
    const bare: RawJwk = { kty: publicJwk.kty, n: publicJwk.n, e: publicJwk.e, kid: 'key-1' };
    expect((await auth0(await token(), await keysOf([bare]))).ok).toBe(true);
    expect(
      (await auth0(await token(), await keysOf([{ ...bare, use: 'sig', key_ops: ['verify'] }]))).ok,
    ).toBe(true);
  });

  it('rejects a key published for another use, algorithm or operation', async () => {
    const bare: RawJwk = { kty: publicJwk.kty, n: publicJwk.n, e: publicJwk.e, kid: 'key-1' };
    const extras: Array<RawJwk> = [
      { use: 'enc' },
      { alg: 'RS512' },
      { alg: 'PS256' },
      { key_ops: ['sign'] },
      { key_ops: ['encrypt'] },
      { key_ops: [] },
    ];
    const results = await Promise.all(
      extras.map(async (extra) => ({
        extra,
        outcome: await auth0(await token(), await keysOf([{ ...bare, ...extra }])),
      })),
    );
    expect(results).toEqual(
      extras.map((extra) => ({ extra, outcome: rejected('verification_failed') })),
    );
  });

  it('rejects a key of another type and ignores it when a fitting key exists', async () => {
    const ecJwk = { ...(await crypto.subtle.exportKey('jwk', ec.publicKey)), kid: 'key-1' };
    expect(await auth0(await token(), await keysOf([ecJwk]))).toEqual(
      rejected('verification_failed'),
    );
    expect(await auth0(await token(), await keysOf([{ ...ecJwk, alg: 'RS256' }]))).toEqual(
      rejected('verification_failed'),
    );
    expect((await auth0(await token(), await keysOf([ecJwk, publicJwk]))).ok).toBe(true);
  });

  it('rejects an RSA key below 2048 bits', async () => {
    const weak = {
      ...(await crypto.subtle.exportKey('jwk', small.publicKey)),
      kid: 'key-1',
      alg: 'RS256',
    };
    expect(await auth0(await token({ key: small.privateKey }), await keysOf([weak]))).toEqual(
      rejected('verification_failed'),
    );
  });

  it('rejects an empty key set and a key set without a usable key', async () => {
    expect(await auth0(await token(), await keysOf([]))).toEqual(rejected('verification_failed'));
    expect(
      await auth0(await token(), await keysOf([{ kty: 'oct', k: 'AAAA', kid: 'key-1' }])),
    ).toEqual(rejected('verification_failed'));
  });

  it('rejects a malformed RSA key that carries the right key id', async () => {
    expect(
      await auth0(await token(), await keysOf([{ kty: 'RSA', n: '***', e: 'AQAB', kid: 'key-1' }])),
    ).toEqual(rejected('verification_failed'));
    expect(await auth0(await token(), await keysOf([{ kty: 'RSA', kid: 'key-1' }]))).toEqual(
      rejected('verification_failed'),
    );
  });

  it('rejects a token when the matching key in the set is a private key', async () => {
    expect(await auth0(await token(), await keysOf([privateJwk]))).toEqual(
      rejected('verification_failed'),
    );
  });

  it('passes a key set failure from the resolver through unchanged', async () => {
    expect(await auth0(await token(), unavailableKeys())).toEqual(rejected('JwksUnavailableError'));
    expect(
      await okta(await token({ header: oktaHeader, claims: oktaClaims() }), unavailableKeys()),
    ).toEqual(rejected('JwksUnavailableError'));
  });

  it('turns any other resolver error into a rejected token', async () => {
    expect(await auth0(await token(), brokenKeys('boom'))).toEqual(rejected('verification_failed'));
    expect(
      await okta(await token({ header: oktaHeader, claims: oktaClaims() }), brokenKeys('boom')),
    ).toEqual(rejected('verification_failed'));
  });

  // A key that matches on `kty`, `kid`, `alg`, `use`, `key_ops` and `ext` counts even when it
  // cannot be used, so a second match makes the lookup ambiguous and the token is rejected.
  it('rejects a token when its key id also names a key that cannot be used', async () => {
    const twin = {
      ...(await crypto.subtle.exportKey('jwk', other.publicKey)),
      kid: 'key-1',
      alg: 'RS256',
    };
    delete twin.key_ops;
    delete twin.ext;
    const extras: Array<RawJwk> = [
      { key_ops: ['verify', 'sign'] },
      { key_ops: ['verify', 'encrypt'] },
      { d: 'AAAA' },
      { d: null },
      { oth: [] },
      { k: 'AAAA' },
      { crv: 'P-256' },
      { n: 1 },
      { n: `${String(twin.n)}=` },
      { e: 'AQAB=' },
      { priv: 'AAAA' },
    ];
    const results = await Promise.all(
      extras.map(async (extra) => {
        const unusable: RawJwk = { ...twin, ...extra };
        const label = JSON.stringify(Object.keys(extra));
        return {
          label,
          first: await auth0(await token(), await keysOf([publicJwk, unusable])),
          second: await auth0(await token(), await keysOf([unusable, publicJwk])),
          oktaOutcome: await okta(
            await token({ header: oktaHeader, claims: oktaClaims() }),
            await keysOf([publicJwk, unusable]),
          ),
          noKid: await auth0(
            await token({ rawHeader: b64u({ alg: 'RS256', typ: 'JWT' }) }),
            await keysOf([publicJwk, { ...unusable, kid: undefined }]),
          ),
        };
      }),
    );
    expect(results).toEqual(
      extras.map((extra) => ({
        label: JSON.stringify(Object.keys(extra)),
        first: rejected('verification_failed'),
        second: rejected('verification_failed'),
        oktaOutcome: rejected('verification_failed'),
        noKid: rejected('verification_failed'),
      })),
    );
  });

  it('still picks the one usable key when the other keys do not match the token', async () => {
    const twin = { ...(await crypto.subtle.exportKey('jwk', other.publicKey)), alg: 'RS256' };
    delete twin.key_ops;
    delete twin.ext;
    const extras: Array<RawJwk> = [
      { kid: 'key-2', d: 'AAAA' },
      { kid: 'key-1', use: 'enc' },
      { kid: 'key-1', alg: 'RS512' },
      { kid: 'key-1', ext: 'yes' },
      { kid: 'key-1', key_ops: ['verify', 'verify'] },
    ];
    const results = await Promise.all(
      extras.map(async (extra) => ({
        extra,
        ok: (await auth0(await token(), await keysOf([publicJwk, { ...twin, ...extra }]))).ok,
      })),
    );
    expect(results).toEqual(extras.map((extra) => ({ extra, ok: true })));
  });

  it('rejects a key with a truthy private AKP member, as jose imported it as a private key', async () => {
    const truthyPrivs: Array<Schema.Json> = ['AAAA', true, 1, [], {}];
    const truthyResults = await Promise.all(
      truthyPrivs.map(async (priv) => ({
        priv,
        outcome: await auth0(await token(), await keysOf([{ ...publicJwk, priv }])),
      })),
    );
    expect(truthyResults).toEqual(
      truthyPrivs.map((priv) => ({ priv, outcome: rejected('verification_failed') })),
    );

    const falsyPrivs: Array<Schema.Json> = ['', 0, false, null];
    const falsyResults = await Promise.all(
      falsyPrivs.map(async (priv) => ({
        priv,
        ok: (await auth0(await token(), await keysOf([{ ...publicJwk, priv }]))).ok,
      })),
    );
    expect(falsyResults).toEqual(falsyPrivs.map((priv) => ({ priv, ok: true })));
  });

  it('rejects the token, without a defect, when Web Crypto refuses the key with an unclassified error', async () => {
    // workerd answers some malformed RSA keys (a zero exponent, a tiny modulus) with an
    // OperationError.
    const refusingSubtle: SubtleCrypto = {
      decrypt: crypto.subtle.decrypt.bind(crypto.subtle),
      deriveBits: crypto.subtle.deriveBits.bind(crypto.subtle),
      deriveKey: crypto.subtle.deriveKey.bind(crypto.subtle),
      digest: crypto.subtle.digest.bind(crypto.subtle),
      encrypt: crypto.subtle.encrypt.bind(crypto.subtle),
      exportKey: crypto.subtle.exportKey.bind(crypto.subtle),
      generateKey: crypto.subtle.generateKey.bind(crypto.subtle),
      sign: crypto.subtle.sign.bind(crypto.subtle),
      unwrapKey: crypto.subtle.unwrapKey.bind(crypto.subtle),
      verify: crypto.subtle.verify.bind(crypto.subtle),
      wrapKey: crypto.subtle.wrapKey.bind(crypto.subtle),
      importKey: () =>
        Promise.reject(
          Object.assign(new Error('Imported RSA key has invalid publicExponent 0.'), {
            name: 'OperationError',
          }),
        ),
    };
    const refusing: Crypto = {
      subtle: refusingSubtle,
      getRandomValues: crypto.getRandomValues.bind(crypto),
      randomUUID: crypto.randomUUID.bind(crypto),
    };
    const exit = await runRaw(
      Effect.exit(
        // A fresh resolver, so the key is imported through the refusing Web Crypto rather than read
        // from a cache.
        verifyAuth0LogoutToken({
          token: await token(),
          issuer: auth0Issuer,
          clientId,
          keys: await keysOf([publicJwk]),
          now,
        }).pipe(Effect.provideService(WebCrypto.WebCrypto, refusing)),
      ),
      Layer.empty,
    );
    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(false);
    const failure = Exit.isFailure(exit) ? Cause.squash(exit.cause) : null;
    expect(isLogoutTokenError(failure) ? failure.reason : null).toBe('verification_failed');
  });
});

describe('registered claims', () => {
  it('requires the exact issuer', async () => {
    const badIssuers: Array<Schema.Json> = [
      'https://tenant.auth0.com',
      'https://TENANT.auth0.com/',
      'https://tenant.auth0.com/ ',
      'http://tenant.auth0.com/',
      '',
      7,
      null,
      ['https://tenant.auth0.com/'],
    ];
    const results = await Promise.all(
      badIssuers.map(async (iss) => ({
        iss,
        outcome: await auth0(await token({ claims: auth0Claims({ iss }) })),
      })),
    );
    expect(results).toEqual(
      badIssuers.map((iss) => ({ iss, outcome: rejected('verification_failed') })),
    );

    expect(await auth0(await token({ claims: auth0Claims({ iss: undefined }) }))).toEqual(
      rejected('verification_failed'),
    );
  });

  it('accepts the audience as a string or inside an array, and nowhere else', async () => {
    expect((await auth0(await token({ claims: auth0Claims({ aud: clientId }) }))).ok).toBe(true);
    expect((await auth0(await token({ claims: auth0Claims({ aud: [clientId] }) }))).ok).toBe(true);
    expect(
      (await auth0(await token({ claims: auth0Claims({ aud: ['x', clientId, 'y'] }) }))).ok,
    ).toBe(true);
    const badAudiences: Array<Schema.Json> = [
      'other',
      'CLIENT-ID',
      '',
      [],
      ['other'],
      [`${clientId}x`],
      7,
      null,
      {},
      [7],
      { 0: clientId },
    ];
    const results = await Promise.all(
      badAudiences.map(async (aud) => ({
        aud,
        outcome: await auth0(await token({ claims: auth0Claims({ aud }) })),
      })),
    );
    expect(results).toEqual(
      badAudiences.map((aud) => ({ aud, outcome: rejected('verification_failed') })),
    );

    expect(await auth0(await token({ claims: auth0Claims({ aud: undefined }) }))).toEqual(
      rejected('verification_failed'),
    );
  });

  it('applies exp with 60 seconds of tolerance', async () => {
    expect((await withAuth0Exp(t - 59)).ok).toBe(true);
    expect(await withAuth0Exp(t - 60)).toEqual(rejected('verification_failed'));
    expect(await withAuth0Exp(t - 61)).toEqual(rejected('verification_failed'));
    expect((await withAuth0Exp(t + 1)).ok).toBe(true);
  });

  it('applies nbf with 60 seconds of tolerance when present', async () => {
    expect((await withAuth0Nbf(t + 60)).ok).toBe(true);
    expect(await withAuth0Nbf(t + 61)).toEqual(rejected('verification_failed'));
    expect((await withAuth0Nbf(t - 100_000)).ok).toBe(true);
  });

  it('applies iat with 60 seconds of tolerance into the future and the maximum age into the past', async () => {
    expect((await withAuth0Iat(t + 60)).ok).toBe(true);
    expect(await withAuth0Iat(t + 61)).toEqual(rejected('verification_failed'));
    // Auth0: 5 minutes plus the 60 second tolerance.
    expect((await withAuth0Iat(t - 360)).ok).toBe(true);
    expect(await withAuth0Iat(t - 361)).toEqual(rejected('verification_failed'));
  });

  it('applies the Okta maximum age of 10 minutes plus the tolerance', async () => {
    expect((await withOktaIat(t - 660)).ok).toBe(true);
    expect(await withOktaIat(t - 661)).toEqual(rejected('verification_failed'));
    expect(await withOktaIat(t + 61)).toEqual(rejected('verification_failed'));
    expect((await withOktaIat(t + 60)).ok).toBe(true);
  });

  it('rejects time claims that are not numbers', async () => {
    const timeClaims = ['exp', 'iat', 'nbf'] as const;
    const badValues: Array<Schema.Json> = ['1', '', null, true, [], {}];
    const pairs = timeClaims.flatMap((claim) => badValues.map((value) => ({ claim, value })));
    const results = await Promise.all(
      pairs.map(async ({ claim, value }) => ({
        key: `${claim}=${JSON.stringify(value)}`,
        outcome: await auth0(await token({ claims: auth0Claims({ [claim]: value }) })),
      })),
    );
    expect(results).toEqual(
      pairs.map(({ claim, value }) => ({
        key: `${claim}=${JSON.stringify(value)}`,
        outcome: rejected('verification_failed'),
      })),
    );
  });

  it('accepts fractional time claims', async () => {
    const outcome = await auth0(
      await token({ claims: auth0Claims({ iat: t + 0.5, exp: t + 120.5 }) }),
    );
    expect(outcome).toEqual({
      ok: true,
      claims: { jti: 'jti-1', iat: t + 0.5, exp: t + 120.5, sub: 'auth0|1', sid: 'sid-1' },
    });
  });

  it('requires iss, aud, iat, exp and jti for Auth0 and adds sub for Okta', async () => {
    const auth0Required = ['iss', 'aud', 'iat', 'exp', 'jti'] as const;
    const auth0Results = await Promise.all(
      auth0Required.map(async (claim) => ({
        claim,
        outcome: await auth0(await token({ claims: auth0Claims({ [claim]: undefined }) })),
      })),
    );
    expect(auth0Results).toEqual(
      auth0Required.map((claim) => ({ claim, outcome: rejected('verification_failed') })),
    );

    const oktaRequired = ['iss', 'aud', 'iat', 'exp', 'jti', 'sub'] as const;
    const oktaResults = await Promise.all(
      oktaRequired.map(async (claim) => ({
        claim,
        outcome: await okta(
          await token({ header: oktaHeader, claims: oktaClaims({ [claim]: undefined }) }),
        ),
      })),
    );
    expect(oktaResults).toEqual(
      oktaRequired.map((claim) => ({ claim, outcome: rejected('verification_failed') })),
    );

    expect(
      (await okta(await token({ header: oktaHeader, claims: oktaClaims({ nbf: undefined }) }))).ok,
    ).toBe(true);
  });

  it('accepts the Okta audience as an array that contains the endpoint', async () => {
    expect(
      (
        await okta(
          await token({ header: oktaHeader, claims: oktaClaims({ aud: ['x', endpointUrl] }) }),
        )
      ).ok,
    ).toBe(true);
    expect(
      await okta(await token({ header: oktaHeader, claims: oktaClaims({ aud: ['x'] }) })),
    ).toEqual(rejected('verification_failed'));
  });
});

describe('Auth0 logout claims', () => {
  it.each([
    ['no events', { events: undefined }],
    ['events as a string', { events: 'x' }],
    ['events as null', { events: null }],
    ['events as an array', { events: [BACKCHANNEL_LOGOUT_EVENT] }],
    ['an empty events object', { events: {} }],
    ['another event', { events: { 'http://schemas.openid.net/event/other': {} } }],
    ['the logout event as null', { events: { [BACKCHANNEL_LOGOUT_EVENT]: null } }],
    ['the logout event as a string', { events: { [BACKCHANNEL_LOGOUT_EVENT]: 'x' } }],
    ['the logout event as a number', { events: { [BACKCHANNEL_LOGOUT_EVENT]: 1 } }],
  ])('rejects %s', async (_name, overrides) => {
    expect(await auth0(await token({ claims: auth0Claims(overrides) }))).toEqual(
      rejected('missing_logout_event'),
    );
  });

  it('accepts the logout event as an object and rejects an array (Back-Channel Logout 1.0, 2.4)', async () => {
    expect(
      (
        await auth0(
          await token({
            claims: auth0Claims({ events: { [BACKCHANNEL_LOGOUT_EVENT]: { a: 1 } } }),
          }),
        )
      ).ok,
    ).toBe(true);
    const badEvents: Array<Schema.Json> = [[], ['x'], [{}]];
    const results = await Promise.all(
      badEvents.map(async (event) => ({
        event,
        outcome: await auth0(
          await token({ claims: auth0Claims({ events: { [BACKCHANNEL_LOGOUT_EVENT]: event } }) }),
        ),
      })),
    );
    expect(results).toEqual(
      badEvents.map((event) => ({ event, outcome: rejected('missing_logout_event') })),
    );
  });

  it('rejects any nonce, even an empty or null one', async () => {
    const nonces: Array<Schema.Json> = ['n', '', null, 0, false, {}];
    const results = await Promise.all(
      nonces.map(async (nonce) => ({
        nonce,
        outcome: await auth0(await token({ claims: auth0Claims({ nonce }) })),
      })),
    );
    expect(results).toEqual(nonces.map((nonce) => ({ nonce, outcome: rejected('nonce_present') })));
  });

  it('checks the logout event before the nonce, and both before sub and sid', async () => {
    expect(
      await auth0(
        await token({
          claims: auth0Claims({ events: {}, nonce: 'n', sub: undefined, sid: undefined }),
        }),
      ),
    ).toEqual(rejected('missing_logout_event'));
    expect(
      await auth0(
        await token({ claims: auth0Claims({ nonce: 'n', sub: undefined, sid: undefined }) }),
      ),
    ).toEqual(rejected('nonce_present'));
  });

  it('needs a sub or a sid, and reads each as a non-empty string', async () => {
    expect(
      await auth0(await token({ claims: auth0Claims({ sub: undefined, sid: undefined }) })),
    ).toEqual(rejected('missing_sub_and_sid'));
    const badOverrides: Array<JsonBag> = [
      { sub: '' },
      { sid: '' },
      { sub: 5 },
      { sid: 5 },
      { sub: null },
      { sid: null },
      { sub: ['a'] },
      { sid: {} },
      { sub: undefined, sid: '' },
      { sub: '', sid: undefined },
    ];
    const results = await Promise.all(
      badOverrides.map(async (overrides) => ({
        overrides,
        outcome: await auth0(await token({ claims: auth0Claims(overrides) })),
      })),
    );
    expect(results).toEqual(
      badOverrides.map((overrides) => ({ overrides, outcome: rejected('invalid_claims') })),
    );
  });

  it('reads jti as a non-empty string', async () => {
    const badJtis: Array<Schema.Json> = ['', 5, null, ['a'], {}];
    const results = await Promise.all(
      badJtis.map(async (jti) => ({
        jti,
        outcome: await auth0(await token({ claims: auth0Claims({ jti }) })),
      })),
    );
    expect(results).toEqual(badJtis.map((jti) => ({ jti, outcome: rejected('invalid_claims') })));
  });

  it('returns null for an absent sub or sid and ignores other claims', async () => {
    expect(
      await auth0(await token({ claims: auth0Claims({ sid: undefined, extra: 'x', exp: t + 7 }) })),
    ).toEqual({
      ok: true,
      claims: { jti: 'jti-1', iat: t, exp: t + 7, sub: 'auth0|1', sid: null },
    });
  });
});

describe('Okta revocation claims', () => {
  it('compares the subject with the client id exactly', async () => {
    const badSubs: Array<Schema.Json> = [
      'other',
      'CLIENT-ID',
      `${clientId} `,
      '',
      5,
      null,
      [clientId],
      {},
    ];
    const results = await Promise.all(
      badSubs.map(async (sub) => ({
        sub,
        outcome: await okta(await token({ header: oktaHeader, claims: oktaClaims({ sub }) })),
      })),
    );
    expect(results).toEqual(badSubs.map((sub) => ({ sub, outcome: rejected('invalid_subject') })));
  });

  it('returns the claims with the subject and no sid', async () => {
    expect(await okta(await token({ header: oktaHeader, claims: oktaClaims() }))).toEqual({
      ok: true,
      claims: { jti: 'jti-1', iat: t, exp: t + 300, sub: clientId, sid: null },
    });
  });

  it('reads jti as a non-empty string and a stray sid as a string', async () => {
    const badJtis: Array<Schema.Json> = ['', 5, null];
    const results = await Promise.all(
      badJtis.map(async (jti) => ({
        jti,
        outcome: await okta(await token({ header: oktaHeader, claims: oktaClaims({ jti }) })),
      })),
    );
    expect(results).toEqual(badJtis.map((jti) => ({ jti, outcome: rejected('invalid_claims') })));

    expect(await okta(await token({ header: oktaHeader, claims: oktaClaims({ sid: 5 }) }))).toEqual(
      rejected('invalid_claims'),
    );
    expect(
      await okta(await token({ header: oktaHeader, claims: oktaClaims({ sid: 'abc' }) })),
    ).toEqual({
      ok: true,
      claims: { jti: 'jti-1', iat: t, exp: t + 300, sub: clientId, sid: 'abc' },
    });
  });

  it('does not reject a nonce, which only Auth0 logout tokens forbid', async () => {
    expect(
      (await okta(await token({ header: oktaHeader, claims: oktaClaims({ nonce: 'n' }) }))).ok,
    ).toBe(true);
  });
});

describe('claim values stay out of the sanitized cause', () => {
  it('names only the library error class and code, never a claim', async () => {
    const effect = verifyAuth0LogoutToken({
      token: await token({
        claims: auth0Claims({ iss: 'https://secret-issuer.example/', sub: 'secret-subject' }),
      }),
      issuer: auth0Issuer,
      clientId,
      keys: goodKeys,
      now,
    });
    const exit = await runRaw(Effect.exit(effect), Layer.empty);
    const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : null;
    const detail = isLogoutTokenError(error) ? error.detail : null;
    expect(JSON.stringify(detail)).not.toContain('secret');
  });
});
