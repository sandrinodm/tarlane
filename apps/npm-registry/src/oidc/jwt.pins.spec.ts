import type { Schema } from 'effect';

import { Effect } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';

import type { JsonRecord } from '../runtime/json.ts';

import { isJsonRecord } from '../runtime/json.ts';
import { oidcKeysRuntime } from '../test/oidc.ts';
import { verifyOidcJwt } from './jwt.ts';

/**
 * Characterisation of the signature and key part of the OIDC JWT verifier. It was written against
 * the hand-written Web Crypto verifier and is kept unchanged through the move to `effect/jose`: the
 * claim rules are pinned by `jwt.spec.ts`, this file pins which tokens a given key set does and
 * does not verify, and the `reason` of each rejection.
 */
const audience = 'npm:registry.npmjs.org';
const githubIssuer = 'https://token.actions.githubusercontent.com';
const jwksUri = `${githubIssuer}/.well-known/jwks`;
const now = 1_900_000_000;

type Jwk = { readonly [key: string]: Schema.Json | undefined };
type JwkEntry = Jwk | Schema.Json;
type ClaimMap = { readonly [key: string]: Schema.Json | undefined };
type Pair = { readonly privateKey: CryptoKey; readonly publicJwk: JsonRecord };
type ServedJwks = { readonly fetch: typeof fetch; readonly calls: Array<string> };

let es: Pair;
let es2: Pair;
let es384: Pair;
let rs: Pair;
let rs2: Pair;
let rsSmall: Pair;
let privateEs: JsonRecord;

/**
 * Ensures Web Crypto returned a key pair.
 */
function assertCryptoKeyPair(value: CryptoKey | CryptoKeyPair): CryptoKeyPair {
  if ('privateKey' in value && 'publicKey' in value) {
    return value;
  }

  throw new Error('expected CryptoKeyPair');
}

/**
 * Exports a Web Crypto key as a JSON JWK record.
 */
async function exportJwk(key: CryptoKey): Promise<JsonRecord> {
  const exported = await crypto.subtle.exportKey('jwk', key);
  if (!isJsonRecord(exported)) {
    throw new Error('expected JSON JWK');
  }

  return exported;
}

/**
 * Generates an ES256 (P-256) or RS256 key pair and its public JWK.
 */
async function generate(kind: 'ES256' | 'ES384' | 'RS256', bits = 2048): Promise<Pair> {
  const pair = assertCryptoKeyPair(
    await crypto.subtle.generateKey(
      kind === 'RS256'
        ? {
            name: 'RSASSA-PKCS1-v1_5',
            modulusLength: bits,
            publicExponent: new Uint8Array([1, 0, 1]),
            hash: 'SHA-256',
          }
        : { name: 'ECDSA', namedCurve: kind === 'ES256' ? 'P-256' : 'P-384' },
      true,
      ['sign', 'verify'],
    ),
  );
  return {
    privateKey: pair.privateKey,
    publicJwk: await exportJwk(pair.publicKey),
  };
}

/**
 * Extracts the URL string from a `fetch` input argument.
 */
function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }

  if (input instanceof URL) {
    return input.href;
  }

  return input.url;
}

/**
 * Base64url-encodes bytes or JSON.
 */
function b64u(value: unknown): string {
  const bytes =
    value instanceof Uint8Array ? value : new TextEncoder().encode(JSON.stringify(value));
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/**
 * Flips one bit in a raw signature buffer and base64url-encodes it.
 */
function flipSignatureBit(bytes: Uint8Array): string {
  const copy = bytes.slice();
  copy[3] = (copy[3] ?? 0) ^ 1;
  return b64u(copy);
}

/**
 * Encodes an unsigned big-endian integer in ASN.1 DER form.
 */
function encodeDerInteger(part: Uint8Array): Uint8Array {
  let start = 0;
  while (start < part.length - 1 && part[start] === 0) {
    start += 1;
  }

  const value = part.slice(start);
  const body = (value[0] ?? 0) >= 0x80 ? new Uint8Array([0, ...value]) : value;
  return new Uint8Array([2, body.length, ...body]);
}

/**
 * Encodes an IEEE P1363 ECDSA signature in ASN.1 DER form.
 */
function encodeDerSignature(bytes: Uint8Array): string {
  const r = encodeDerInteger(bytes.slice(0, 32));
  const s = encodeDerInteger(bytes.slice(32));
  return b64u(new Uint8Array([0x30, r.length + s.length, ...r, ...s]));
}

/**
 * Valid GitHub claims.
 */
function claims(overrides: ClaimMap = {}) {
  return {
    iss: githubIssuer,
    sub: 'repo:tarlane-dev/registry',
    aud: audience,
    exp: now + 300,
    iat: now - 30,
    nbf: now - 30,
    jti: 'jwt-id',
    ...overrides,
  };
}

type Sign = {
  readonly alg?: 'ES256' | 'RS256';
  readonly header?: ClaimMap;
  readonly key?: Pair;
  readonly signature?: (bytes: Uint8Array) => string;
};

/**
 * Signs a token with a pair; the signature segment can be rewritten.
 */
async function sign(pair: Pair, options: Sign = {}, payload: ClaimMap = claims()): Promise<string> {
  const alg = options.alg ?? (pair.publicJwk.kty === 'RSA' ? 'RS256' : 'ES256');
  const input = `${b64u({ typ: 'JWT', alg, kid: 'kid-1', ...options.header })}.${b64u(payload)}`;
  const raw = new Uint8Array(
    await crypto.subtle.sign(
      alg === 'RS256' ? { name: 'RSASSA-PKCS1-v1_5' } : { name: 'ECDSA', hash: 'SHA-256' },
      (options.key ?? pair).privateKey,
      new TextEncoder().encode(input),
    ),
  );
  return `${input}.${options.signature === undefined ? b64u(raw) : options.signature(raw)}`;
}

/**
 * Serves a discovery document and a JWKS with the given keys.
 */
function fetchWith(keys: ReadonlyArray<JwkEntry>): ServedJwks {
  const calls: Array<string> = [];
  const handler: typeof fetch = async (url) => {
    const href = requestUrl(url);
    calls.push(href);
    if (href === `${githubIssuer}/.well-known/openid-configuration`) {
      return Response.json({ jwks_uri: jwksUri });
    }

    return href === jwksUri ? Response.json({ keys }) : new Response('not found', { status: 404 });
  };
  return { fetch: handler, calls };
}

type Outcome = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * Verifies a token against a key set, in a fresh cache partition.
 */
async function verify(
  token: string,
  keys: ReadonlyArray<JwkEntry>,
  extra: { fetch?: typeof fetch } = {},
): Promise<Outcome> {
  const served = fetchWith(keys);
  return oidcKeysRuntime.runPromise(
    verifyOidcJwt(token, {
      expectedAudience: audience,
      nowSeconds: now,
      fetchJwks: extra.fetch ?? served.fetch,
      cacheKey: `pins-${crypto.randomUUID()}`,
    }).pipe(
      Effect.map((): Outcome => ({ ok: true })),
      Effect.catchTag('OidcJwtError', (error) =>
        Effect.succeed<Outcome>({ ok: false, reason: error.reason }),
      ),
    ),
  );
}

const jwk = (pair: Pair, extra: Jwk = {}) => ({ ...pair.publicJwk, kid: 'kid-1', ...extra });
const rejected = (reason: string): Outcome => ({ ok: false, reason });
const accepted: Outcome = { ok: true };

beforeAll(async () => {
  [es, es2, es384, rs, rs2, rsSmall] = await Promise.all([
    generate('ES256'),
    generate('ES256'),
    generate('ES384'),
    generate('RS256'),
    generate('RS256'),
    generate('RS256', 1024),
  ]);
  privateEs = await exportJwk(es.privateKey);
});

describe('algorithms', () => {
  it('verifies ES256 and RS256 tokens', async () => {
    expect(await verify(await sign(es), [jwk(es)])).toEqual(accepted);
    expect(await verify(await sign(rs), [jwk(rs)])).toEqual(accepted);
  });

  it.each([
    ['ES384'],
    ['ES512'],
    ['RS384'],
    ['RS512'],
    ['PS256'],
    ['EdDSA'],
    ['HS256'],
    ['none'],
    ['rs256'],
    [''],
  ])('rejects alg %j before fetching anything', async (alg) => {
    const served = fetchWith([jwk(es)]);
    expect(
      await verify(await sign(es, { header: { alg } }), [jwk(es)], { fetch: served.fetch }),
    ).toEqual(rejected('unsupported algorithm'));
    expect(served.calls).toEqual([]);
  });

  it('rejects an HS256 token signed with the public key as the shared secret, before any fetch', async () => {
    const secret = new TextEncoder().encode(JSON.stringify(jwk(rs)));
    const key = await crypto.subtle.importKey(
      'raw',
      secret,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const input = `${b64u({ typ: 'JWT', alg: 'HS256', kid: 'kid-1' })}.${b64u(claims())}`;
    const mac = new Uint8Array(
      await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(input)),
    );
    const served = fetchWith([jwk(rs)]);
    expect(await verify(`${input}.${b64u(mac)}`, [jwk(rs)], { fetch: served.fetch })).toEqual(
      rejected('unsupported algorithm'),
    );
    expect(served.calls).toEqual([]);
  });

  it('does not verify an ES256 token with an RSA key or an RS256 token with an EC key', async () => {
    // A JWK that names its algorithm is skipped; one that does not fails to import for the other
    // algorithm.
    expect(await verify(await sign(es), [jwk(rs)])).toEqual(rejected('signing key unavailable'));
    expect(await verify(await sign(es), [jwk(rs, { alg: undefined })])).toEqual(
      rejected('malformed token'),
    );
    expect(await verify(await sign(rs), [jwk(es, { alg: undefined })])).toEqual(
      rejected('malformed token'),
    );
    expect(await verify(await sign(es), [jwk(es384, { alg: undefined })])).toEqual(
      rejected('malformed token'),
    );
    expect(await verify(await sign(es), [jwk(es384, { alg: 'ES384' })])).toEqual(
      rejected('signing key unavailable'),
    );
  });
});

describe('key selection', () => {
  it('picks the key with the exact key id', async () => {
    expect(await verify(await sign(es), [jwk(es2, { kid: 'kid-2' }), jwk(es)])).toEqual(accepted);
    expect(await verify(await sign(es), [jwk(es, { kid: 'KID-1' })])).toEqual(
      rejected('signing key unavailable'),
    );
    expect(await verify(await sign(es), [jwk(es, { kid: undefined })])).toEqual(
      rejected('signing key unavailable'),
    );
    expect(await verify(await sign(es), [])).toEqual(rejected('signing key unavailable'));
  });

  it('uses the first key when two share a key id', async () => {
    expect(await verify(await sign(es), [jwk(es), jwk(es2)])).toEqual(accepted);
    expect(await verify(await sign(es), [jwk(es2), jwk(es)])).toEqual(
      rejected('invalid signature'),
    );
  });

  it('refuses a key published for another algorithm and accepts one without alg', async () => {
    expect(await verify(await sign(es), [jwk(es, { alg: 'RS256' })])).toEqual(
      rejected('signing key unavailable'),
    );
    expect(await verify(await sign(es), [jwk(es, { alg: 'ES256' })])).toEqual(accepted);
    expect(await verify(await sign(es), [jwk(es, { alg: undefined })])).toEqual(accepted);
    expect(await verify(await sign(rs), [jwk(rs, { alg: 'ES256' })])).toEqual(
      rejected('signing key unavailable'),
    );
  });

  it('refuses a key restricted to another use', async () => {
    expect(await verify(await sign(es), [jwk(es, { use: 'enc' })])).toEqual(
      rejected('malformed token'),
    );
    expect(await verify(await sign(es), [jwk(es, { use: 'sig' })])).toEqual(accepted);
  });

  it('refuses a key that may not verify', async () => {
    expect(await verify(await sign(es), [jwk(es, { key_ops: ['sign'] })])).toEqual(
      rejected('malformed token'),
    );
    expect(await verify(await sign(es), [jwk(es, { key_ops: [] })])).toEqual(
      rejected('malformed token'),
    );
    expect(await verify(await sign(es), [jwk(es, { key_ops: ['verify'] })])).toEqual(accepted);
  });

  it('refuses a private key published in the key set', async () => {
    expect(await verify(await sign(es), [{ ...privateEs, kid: 'kid-1' }])).toEqual(
      rejected('malformed token'),
    );
  });

  it('refuses a malformed key that carries the key id', async () => {
    expect(await verify(await sign(es), [{ kid: 'kid-1', kty: 'EC', crv: 'P-256' }])).toEqual(
      rejected('malformed token'),
    );
    expect(await verify(await sign(es), [jwk(es, { x: '***' })])).toEqual(
      rejected('malformed token'),
    );
    expect(await verify(await sign(rs), [jwk(rs, { n: '***' })])).toEqual(
      rejected('malformed token'),
    );
    expect(await verify(await sign(es), [{ kid: 'kid-1', kty: 'oct', k: 'AAAA' }])).toEqual(
      rejected('malformed token'),
    );
  });

  it('ignores keys without a usable key id when another key matches', async () => {
    expect(await verify(await sign(es), [{ kty: 'EC' }, 'junk', null, jwk(es)])).toEqual(accepted);
  });
});

describe('signatures', () => {
  it('rejects a flipped bit, a foreign key, a truncated and an extended signature', async () => {
    expect(await verify(await sign(es, { signature: flipSignatureBit }), [jwk(es)])).toEqual(
      rejected('invalid signature'),
    );
    expect(await verify(await sign(rs, { signature: flipSignatureBit }), [jwk(rs)])).toEqual(
      rejected('invalid signature'),
    );
    expect(await verify(await sign(es, { key: es2 }), [jwk(es)])).toEqual(
      rejected('invalid signature'),
    );
    expect(await verify(await sign(rs, { key: rs2 }), [jwk(rs)])).toEqual(
      rejected('invalid signature'),
    );
    expect(
      await verify(await sign(es, { signature: (bytes) => b64u(bytes.slice(0, 63)) }), [jwk(es)]),
    ).toEqual(rejected('invalid signature'));
    expect(
      await verify(await sign(es, { signature: (bytes) => b64u(new Uint8Array([...bytes, 0])) }), [
        jwk(es),
      ]),
    ).toEqual(rejected('invalid signature'));
    expect(
      await verify(await sign(rs, { signature: (bytes) => b64u(bytes.slice(1)) }), [jwk(rs)]),
    ).toEqual(rejected('invalid signature'));
  });

  it('rejects an ES256 signature in DER form', async () => {
    expect(await verify(await sign(es, { signature: encodeDerSignature }), [jwk(es)])).toEqual(
      rejected('invalid signature'),
    );
  });

  it('rejects an empty signature segment, a padded one and one with other characters as malformed', async () => {
    expect(await verify(await sign(es, { signature: () => '' }), [jwk(es)])).toEqual(
      rejected('malformed token'),
    );
    expect(
      await verify(await sign(es, { signature: (bytes) => `${b64u(bytes)}=` }), [jwk(es)]),
    ).toEqual(rejected('malformed token'));
    expect(
      await verify(await sign(es, { signature: (bytes) => `${b64u(bytes)}!` }), [jwk(es)]),
    ).toEqual(rejected('malformed token'));
    expect(
      await verify(await sign(es, { signature: (bytes) => `${b64u(bytes)}+` }), [jwk(es)]),
    ).toEqual(rejected('malformed token'));
  });

  it('does not verify a signature made over a different payload', async () => {
    const [header, , signature] = (await sign(es)).split('.');
    if (header === undefined || signature === undefined) {
      throw new Error('expected compact JWT');
    }

    expect(
      await verify(`${header}.${b64u(claims({ sub: 'repo:evil/evil' }))}.${signature}`, [jwk(es)]),
    ).toEqual(rejected('invalid signature'));
  });
});

describe('header parameters that carry no trust', () => {
  it('ignores an embedded key, key URL and certificate chain', async () => {
    const attacker = await generate('ES256');
    const headers: ReadonlyArray<ClaimMap> = [
      { jwk: jwk(attacker) },
      { jku: 'https://evil.example/jwks.json' },
      { x5u: 'https://evil.example/cert.pem' },
      { x5c: ['AAAA'] },
    ];
    await Promise.all(
      headers.map(async (header) => {
        const served = fetchWith([jwk(es)]);
        const token = await sign(es, { header, key: attacker });
        expect(await verify(token, [jwk(es)], { fetch: served.fetch })).toEqual(
          rejected('invalid signature'),
        );
        expect(served.calls.every((url) => url.startsWith(githubIssuer))).toBe(true);
      }),
    );
  });

  it.each<[string, ClaimMap]>([
    ['crit', { crit: ['exp'] }],
    ['an empty crit', { crit: [] }],
    ['b64: false', { b64: false }],
    ['b64: true', { b64: true }],
  ])('refuses a correctly signed token whose header has %s', async (_label, header) => {
    expect(await verify(await sign(es, { header }), [jwk(es)])).toEqual(
      rejected('malformed token'),
    );
  });

  it('accepts a token with harmless extra header members', async () => {
    expect(
      await verify(await sign(es, { header: { x5t: 'abc', cty: 'JWT', note: [1, { a: 2 }] } }), [
        jwk(es),
      ]),
    ).toEqual(accepted);
  });
});

describe('key size', () => {
  it('accepts an RSA key of 2048 bits', async () => {
    expect(await verify(await sign(rs), [jwk(rs)])).toEqual(accepted);
  });

  it('refuses a token signed by a published RSA key of 1024 bits', async () => {
    expect(await verify(await sign(rsSmall), [jwk(rsSmall)])).toEqual(rejected('malformed token'));
  });

  it('does not accept a token signed by a 1024 bit key that is not published', async () => {
    expect(await verify(await sign(rsSmall), [jwk(rs)])).toEqual(rejected('invalid signature'));
  });
});
