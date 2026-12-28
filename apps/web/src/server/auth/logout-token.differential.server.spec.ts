import { runRaw } from '@/test/runtime.ts';
import { Cause, Effect, Exit, Layer, Predicate, Schema } from 'effect';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import type { RawJwk } from './jwks.server.ts';
import type { KeyResolver } from './logout-token.server.ts';
import type { ReferenceOutcome } from './test/jose-reference.ts';

import {
  BACKCHANNEL_LOGOUT_EVENT,
  GLOBAL_TOKEN_REVOCATION_TYPE,
  LogoutTokenError,
  makeKeyResolver,
  verifyAuth0LogoutToken,
  verifyOktaRevocationToken,
} from './logout-token.server.ts';
import { referenceKeys, referenceVerifyAuth0, referenceVerifyOkta } from './test/jose-reference.ts';

/**
 * Differential test of the logout-token verifier against the `jose` reference.
 *
 * `test/jose-reference.ts` is the verifier written directly on `jose`, kept as an independent
 * oracle. This spec generates a corpus of valid tokens and of tokens with one defect (or, for a
 * sample, two), signed with throwaway keys, runs both verifiers on every case and compares
 * accept/reject, the claims of an accepted token and the `reason` of a rejection.
 *
 * Every disagreement must belong to a family listed in {@link stricter}: the verifier under test may
 * refuse tokens the reference accepted, only for the stated reason, and never the other way round.
 */
const auth0Issuer = 'https://tenant.auth0.com/';
const oktaIssuer = 'https://example.okta.com';
const clientId = 'client-id';
const endpointUrl = 'https://dashboard.example/api/auth/okta/global-token-revocation';
const now = new Date('2026-10-26T12:00:00Z');
const t = Math.floor(now.getTime() / 1000);

const isLogoutTokenError = Schema.is(LogoutTokenError);

type Kind = 'auth0' | 'okta';

/**
 * A raw JSON number or fragment that `JSON.stringify` cannot produce.
 */
type Raw = {
  readonly _tag: 'Raw';
  readonly text: string;
};

/**
 * Creates a raw JSON fragment marker.
 */
const raw = (text: string): Raw => ({ _tag: 'Raw', text });

/**
 * Runtime type guard for {@link Raw}.
 */
const isRaw = (value: unknown): value is Raw => Predicate.isTagged(value, 'Raw');

/**
 * JSON-like test value allowing raw JSON fragments.
 */
type TestJson =
  | string
  | number
  | boolean
  | null
  | Raw
  | ReadonlyArray<TestJson>
  | { readonly [key: string]: TestJson | undefined };

/**
 * Mutable dictionary of test claim or header values.
 */
type TestBag = Record<string, TestJson | undefined>;

/**
 * One generated case.
 */
type Case = {
  readonly family: string;
  readonly name: string;
  readonly kind: Kind;
  readonly token: string;
  readonly keys: ReadonlyArray<RawJwk>;
  /**
   * For a fuzz case: the families of the mutations it combines.
   */
  readonly from?: ReadonlyArray<string>;
};

/**
 * Families where the new verifier refuses what the reference accepted, with the reason.
 */
const stricter = {
  'signature-noncanonical-base64':
    'effect/jose accepts only canonical base64url, so a signature whose unused trailing bits are not zero is refused',
  'header-b64-ignored':
    'effect/jose refuses a token whose header has `b64` at all; jose reads it only when `crit` lists it',
  'header-crit-b64':
    'effect/jose refuses any `crit` header parameter; jose accepts `crit: ["b64"]` with `b64: true`',
  'header-typed-member':
    'effect/jose requires `cty` to be a string when present; jose does not look at it',
  'header-nonfinite-member':
    'effect/jose reads the header as JSON values, which have no Infinity; jose ignores members it does not know',
  'payload-infinite-time':
    'effect/jose accepts only finite numbers for exp, nbf and iat; jose accepts an exp of Infinity (1e999 in JSON)',
  'logout-event-array':
    'effect/jose path decodes the logout event member as a JSON object and refuses an array, as Back-Channel Logout 1.0 section 2.4 requires; the reference accepted any object or array (intended difference, web-auth#8)',
  'audience-non-string-member':
    'effect/jose requires `aud` to be a string or an array of strings; jose accepts an array that holds the audience and other values',
} as const;

/**
 * Reason differences allowed when a token with two defects has a `sub` or `jti` of the wrong type:
 * `effect/jose` checks the type of the registered claims before it looks at their values, and the
 * reference verifier did not.
 */
const claimTypeFirst = /\b(jti|sub)=(?!text\b|digits\b)/;

/**
 * Seeded generator, so a failing case can be replayed.
 */
function seeded(seed: number): () => number {
  let state = seed >>> 0;

  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;

    return state / 2 ** 32;
  };
}

/**
 * Generates an RSA signing key pair of the requested modulus size.
 */
function generateRsaKeyPair(bits: number): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: bits,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );
}

/**
 * Splits a valid 3-segment compact JWS into its three parts.
 */
function splitCompactToken(token: string): [string, string, string] {
  const parts = token.split('.');
  return [parts[0] ?? '', parts[1] ?? '', parts[2] ?? ''];
}

let rsa: CryptoKeyPair;
let other: CryptoKeyPair;
let small: CryptoKeyPair;
let ec: CryptoKeyPair;
let goodJwk: RawJwk;
let otherJwk: RawJwk;
let smallJwk: RawJwk;
let ecJwk: RawJwk;
let privateJwk: RawJwk;

/**
 * Serialises claims, writing {@link Raw} members as given.
 */
function stringify(value: unknown): string {
  if (isRaw(value)) {
    return value.text;
  }

  if (Array.isArray(value)) {
    return `[${value.map(stringify).join(',')}]`;
  }

  if (typeof value === 'object' && value !== null) {
    const members = Object.entries(value)
      .filter(([, member]) => member !== undefined)
      .map(([key, member]) => `${JSON.stringify(key)}:${stringify(member)}`);
    return `{${members.join(',')}}`;
  }

  return JSON.stringify(value);
}

/**
 * Base64url-encodes text.
 */
const b64u = (text: string) => Buffer.from(text).toString('base64url');

/**
 * Valid claims for a kind of token.
 */
function claimsFor(kind: Kind): TestBag {
  return kind === 'auth0'
    ? {
        iss: auth0Issuer,
        aud: clientId,
        iat: t,
        exp: t + 120,
        jti: 'jti-1',
        sub: 'auth0|1',
        sid: 'sid-1',
        events: { [BACKCHANNEL_LOGOUT_EVENT]: {} },
      }
    : {
        iss: oktaIssuer,
        aud: endpointUrl,
        sub: clientId,
        iat: t,
        nbf: t - 300,
        exp: t + 300,
        jti: 'jti-1',
      };
}

/**
 * Valid header for a kind of token.
 */
function headerFor(kind: Kind) {
  return {
    alg: 'RS256',
    typ: kind === 'auth0' ? 'JWT' : GLOBAL_TOKEN_REVOCATION_TYPE,
    kid: 'key-1',
  };
}

/**
 * Signs `header.payload` and returns the compact token.
 */
async function sign(
  header: string,
  payload: string,
  key: CryptoKey = rsa.privateKey,
): Promise<string> {
  const input = `${header}.${payload}`;
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(input),
  );
  return `${input}.${Buffer.from(signature).toString('base64url')}`;
}

/**
 * Drops members set to `undefined`, which a JSON document cannot hold.
 */
function withoutUndefined(keys: ReadonlyArray<RawJwk>): Array<RawJwk> {
  return keys.map((key) =>
    Object.fromEntries(Object.entries(key).filter(([, member]) => member !== undefined)),
  );
}

/**
 * The key set most cases use.
 */
const goodKeys = (): ReadonlyArray<RawJwk> => [goodJwk];

/**
 * Builds the corpus.
 */
async function buildCorpus(): Promise<Array<Case>> {
  const pending: Array<Promise<Case>> = [];
  const random = seeded(20_261_111);

  /**
   * Queues a case from a header and a claims object, snapshotting both immediately.
   */
  const add = (
    family: string,
    name: string,
    kind: Kind,
    parts: {
      header?: TestBag;
      claims?: TestBag;
      rawHeader?: string;
      rawPayload?: string;
      key?: CryptoKey;
      keys?: ReadonlyArray<RawJwk>;
      transform?: (token: string) => string;
    } = {},
  ) => {
    const header = parts.rawHeader ?? b64u(stringify({ ...headerFor(kind), ...parts.header }));
    const payload = parts.rawPayload ?? b64u(stringify({ ...claimsFor(kind), ...parts.claims }));
    const signingKey = parts.key;
    const keys = parts.keys ?? goodKeys();
    const transform = parts.transform;
    pending.push(
      sign(header, payload, signingKey).then((token) => ({
        family,
        name,
        kind,
        token: transform === undefined ? token : transform(token),
        keys,
      })),
    );
  };

  const kinds: Array<Kind> = ['auth0', 'okta'];
  const values: Array<[string, TestJson]> = [
    ['null', null],
    ['true', true],
    ['false', false],
    ['zero', 0],
    ['one', 1],
    ['minus-one', -1],
    ['float', 1.5],
    ['empty-string', ''],
    ['text', 'x'],
    ['digits', '12345'],
    ['empty-array', []],
    ['array-of-text', ['x']],
    ['array-of-number', [1]],
    ['empty-object', {}],
    ['object', { a: 1 }],
    ['huge', 2 ** 60],
    ['infinite', raw('1e999')],
    ['negative-infinite', raw('-1e999')],
  ];

  const [validAuth0, validOkta] = await Promise.all([buildOne('auth0'), buildOne('okta')]);
  const validByKind: Record<Kind, string> = { auth0: validAuth0, okta: validOkta };

  for (const kind of kinds) {
    add('valid', `${kind} valid`, kind);

    // Every claim set to every kind of value, and removed.
    const claimNames = [
      'iss',
      'aud',
      'sub',
      'iat',
      'exp',
      'nbf',
      'jti',
      'sid',
      'events',
      'nonce',
      'extra',
    ];
    for (const claim of claimNames) {
      add(`claim-${claim}`, `${kind} ${claim} removed`, kind, {
        claims: { [claim]: undefined },
      });
      for (const [label, value] of values) {
        const family =
          isRaw(value) && ['iat', 'exp', 'nbf'].includes(claim)
            ? 'payload-infinite-time'
            : `claim-${claim}`;
        add(family, `${kind} ${claim}=${label}`, kind, { claims: { [claim]: value } });
      }
    }

    // The logout event member must be a JSON object; the reference also accepted an array.
    if (kind === 'auth0') {
      for (const [label, value] of [
        ['empty-array', []],
        ['array-of-text', ['x']],
        ['array-of-object', [{}]],
      ] as const) {
        add('logout-event-array', `${kind} events member=${label}`, kind, {
          claims: { events: { [BACKCHANNEL_LOGOUT_EVENT]: value } },
        });
      }
    }

    // Time boundaries around the tolerance and the maximum age.
    const offsets = [
      -86_400, -3600, -700, -661, -660, -659, -400, -361, -360, -359, -301, -300, -299, -120, -61,
      -60, -59, -2, -1, 0, 1, 2, 59, 60, 61, 120, 299, 300, 301, 359, 360, 361, 659, 660, 661, 3600,
      86_400,
    ];
    for (const offset of offsets) {
      add('time-exp', `${kind} exp=t${offset >= 0 ? '+' : ''}${offset}`, kind, {
        claims: { exp: t + offset },
      });
      add('time-nbf', `${kind} nbf=t${offset >= 0 ? '+' : ''}${offset}`, kind, {
        claims: { nbf: t + offset },
      });
      add('time-iat', `${kind} iat=t${offset >= 0 ? '+' : ''}${offset}`, kind, {
        claims: { iat: t + offset, exp: t + 3600 },
      });
      add('time-iat-fraction', `${kind} iat=t${offset}.5`, kind, {
        claims: { iat: t + offset + 0.5, exp: t + 3600 },
      });
    }

    // Issuer and audience forms.
    const issuer = kind === 'auth0' ? auth0Issuer : oktaIssuer;
    const audience = kind === 'auth0' ? clientId : endpointUrl;
    for (const iss of [
      issuer.toUpperCase(),
      `${issuer}/`,
      issuer.slice(0, -1),
      ` ${issuer}`,
      issuer.replace('https', 'http'),
    ]) {
      add('issuer', `${kind} iss=${iss}`, kind, { claims: { iss } });
    }

    for (const aud of [
      [audience],
      [audience, 'x'],
      ['x', audience],
      ['x'],
      [],
      [audience.toUpperCase()],
      [`${audience} `],
      [audience, 5],
    ]) {
      add(
        aud.some((member) => typeof member !== 'string')
          ? 'audience-non-string-member'
          : 'audience',
        `${kind} aud=${JSON.stringify(aud)}`,
        kind,
        { claims: { aud } },
      );
    }

    // Header parameters.
    const allHeaderValues: Array<[string, TestJson]> = [
      ...values,
      ['jwt', 'JWT'],
      ['at+jwt', 'at+jwt'],
      ['logout', 'logout+jwt'],
      ['okta', GLOBAL_TOKEN_REVOCATION_TYPE],
      ['upper-okta', GLOBAL_TOKEN_REVOCATION_TYPE.toUpperCase()],
    ];
    for (const member of [
      'alg',
      'typ',
      'kid',
      'cty',
      'crit',
      'b64',
      'jwk',
      'jku',
      'x5u',
      'x5c',
      'x5t',
      'zip',
      'enc',
      'extra',
    ]) {
      add(`header-${member}`, `${kind} header ${member} removed`, kind, {
        header: { [member]: undefined },
      });
      for (const [label, value] of allHeaderValues) {
        const family = headerValueFamily(member, value);
        add(family, `${kind} header ${member}=${label}`, kind, {
          header: { [member]: value },
        });
      }
    }

    for (const alg of [
      'RS384',
      'RS512',
      'PS256',
      'ES256',
      'HS256',
      'EdDSA',
      'none',
      'NONE',
      'rs256',
      'RS256 ',
      ' RS256',
    ]) {
      add('header-alg', `${kind} alg=${alg}`, kind, { header: { alg } });
    }

    for (const crit of [['b64'], ['exp'], ['b64', 'b64'], [], ['x']]) {
      add(
        crit.length > 0 && crit.every((name) => name === 'b64') ? 'header-crit-b64' : 'header-crit',
        `${kind} crit=${JSON.stringify(crit)}`,
        kind,
        {
          header: { crit, b64: true },
        },
      );
      add('header-crit', `${kind} crit=${JSON.stringify(crit)} no b64`, kind, {
        header: { crit },
      });
    }

    add('header-crit-b64', `${kind} b64=false crit`, kind, {
      header: { b64: false, crit: ['b64'] },
    });
    add('header-b64-ignored', `${kind} b64=false`, kind, { header: { b64: false } });

    // Segment structure and encoding.
    const valid = splitCompactToken(validByKind[kind]);
    const structural: Array<[string, string]> = [
      ['two segments', `${valid[0]}.${valid[1]}`],
      ['four segments', `${valid.join('.')}.x`],
      ['five segments', `${valid.join('.')}.x.y`],
      ['trailing dot', `${valid.join('.')}.`],
      ['leading dot', `.${valid.join('.')}`],
      ['empty header', `.${valid[1]}.${valid[2]}`],
      ['empty payload', `${valid[0]}..${valid[2]}`],
      ['empty signature', `${valid[0]}.${valid[1]}.`],
      ['whitespace around', ` ${valid.join('.')} `],
      [
        'newline in header',
        `${valid[0].slice(0, 10)}\n${valid[0].slice(10)}.${valid[1]}.${valid[2]}`,
      ],
      [
        'space in payload',
        `${valid[0]}.${valid[1].slice(0, 10)} ${valid[1].slice(10)}.${valid[2]}`,
      ],
      ['padded header', `${valid[0]}==.${valid[1]}.${valid[2]}`],
      ['padded payload', `${valid[0]}.${valid[1]}==.${valid[2]}`],
      ['padded signature', `${valid[0]}.${valid[1]}.${valid[2]}=`],
      [
        'standard alphabet signature',
        `${valid[0]}.${valid[1]}.${Buffer.from(valid[2], 'base64url').toString('base64')}`,
      ],
      ['unicode in signature', `${valid[0]}.${valid[1]}.${valid[2]}é`],
      ['bearer prefix', `Bearer ${valid.join('.')}`],
      ['quoted', `"${valid.join('.')}"`],
      ['uppercase', valid.join('.').toUpperCase()],
      ['reversed', valid.toReversed().join('.')],
    ];
    for (const [label, token] of structural) {
      pending.push(
        Promise.resolve({
          family: 'structure',
          name: `${kind} ${label}`,
          kind,
          token,
          keys: goodKeys(),
        }),
      );
    }

    // Signature mutations.
    const [header0, payload0, signature0] = valid;
    const signature = Buffer.from(signature0, 'base64url');
    for (const position of [0, 1, 7, 100, 200, 254, 255]) {
      const flipped = Buffer.from(signature);
      flipped[position] = (flipped[position] ?? 0) ^ 0x80;
      pending.push(
        Promise.resolve({
          family: 'signature',
          name: `${kind} signature byte ${position} flipped`,
          kind,
          token: `${header0}.${payload0}.${flipped.toString('base64url')}`,
          keys: goodKeys(),
        }),
      );
    }

    for (const length of [0, 1, 128, 255]) {
      pending.push(
        Promise.resolve({
          family: 'signature',
          name: `${kind} signature cut to ${length}`,
          kind,
          token: `${header0}.${payload0}.${signature.subarray(0, length).toString('base64url')}`,
          keys: goodKeys(),
        }),
      );
    }

    for (const extra of [1, 2, 3]) {
      pending.push(
        Promise.resolve({
          family: 'signature',
          name: `${kind} signature plus ${extra}`,
          kind,
          token: `${header0}.${payload0}.${Buffer.concat([signature, Buffer.alloc(extra)]).toString('base64url')}`,
          keys: goodKeys(),
        }),
      );
    }

    // The last character carries only 4 data bits (256 bytes → 342 characters): vary the 2
    // unused bits.
    const lastIndex = alphabet.indexOf(signature0.slice(-1));
    for (const delta of [1, 2, 3]) {
      const changed = alphabet[(lastIndex & ~3) | ((lastIndex + delta) & 3)] ?? 'A';
      pending.push(
        Promise.resolve({
          family: 'signature-noncanonical-base64',
          name: `${kind} signature last char ${delta}`,
          kind,
          token: `${header0}.${payload0}.${signature0.slice(0, -1)}${changed}`,
          keys: goodKeys(),
        }),
      );
    }

    add('signature', `${kind} signed by another key`, kind, { key: other.privateKey });
    add('signature', `${kind} signed by another key, its key published as key-1`, kind, {
      key: other.privateKey,
      keys: [{ ...otherJwk, kid: 'key-1' }],
    });
    add('signature', `${kind} signed by the small key`, kind, {
      key: small.privateKey,
      keys: [{ ...smallJwk, kid: 'key-1' }],
    });

    // Payload shapes.
    const payloadShapes: Array<[string, string]> = [
      ['not json', 'not json'],
      ['array', '[]'],
      ['string', '"x"'],
      ['null', 'null'],
      ['number', '1'],
      ['empty', ''],
      ['trailing garbage', `${stringify(claimsFor(kind))} x`],
      ['trailing whitespace', `${stringify(claimsFor(kind))}  \n`],
      ['leading whitespace', `  ${stringify(claimsFor(kind))}`],
      ['bom', `﻿${stringify(claimsFor(kind))}`],
      [
        'duplicate exp, last valid',
        stringify(claimsFor(kind)).replace(/^\{/, `{"exp":${t - 9999},`),
      ],
      [
        'duplicate exp, last expired',
        stringify(claimsFor(kind)).replace(/\}$/, `,"exp":${t - 9999}}`),
      ],
      ['duplicate jti', stringify(claimsFor(kind)).replace(/\}$/, ',"jti":"other"}')],
      [
        '__proto__ member',
        stringify(claimsFor(kind)).replace(/\}$/, ',"__proto__":{"nonce":"x"}}'),
      ],
      ['constructor member', stringify(claimsFor(kind)).replace(/\}$/, ',"constructor":1}')],
      [
        'unicode escapes in a name',
        stringify(claimsFor(kind)).replace('"iss"', String.raw`"\u0069ss"`),
      ],
      ['lone surrogate', stringify(claimsFor(kind)).replace(/\}$/, String.raw`,"x":"\ud800"}`)],
      [
        'nested depth',
        stringify(claimsFor(kind)).replace(/\}$/, `,"x":${'['.repeat(200)}${']'.repeat(200)}}`),
      ],
    ];
    for (const [label, text] of payloadShapes) {
      add('payload-shape', `${kind} payload ${label}`, kind, { rawPayload: b64u(text) });
    }

    add('payload-shape', `${kind} payload with invalid UTF-8`, kind, {
      rawPayload: Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]).toString('base64url'),
    });
    add('header-shape', `${kind} header invalid UTF-8`, kind, {
      rawHeader: Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]).toString('base64url'),
    });
    for (const text of [
      'not json',
      '[]',
      '"RS256"',
      'null',
      '',
      '{}',
      '{"alg":"RS256"}',
      `${stringify(headerFor(kind))} x`,
      `﻿${stringify(headerFor(kind))}`,
    ]) {
      add('header-shape', `${kind} header ${JSON.stringify(text).slice(0, 30)}`, kind, {
        rawHeader: b64u(text),
      });
    }

    // Key sets.
    const bare: RawJwk = { kty: goodJwk.kty, n: goodJwk.n, e: goodJwk.e };
    const extraMembersJwk = {
      ...goodJwk,
      x5c: ['AAAA'],
      x5t: 'x',
      x5u: 'https://evil.example/',
      custom: { a: 1 },
    };
    const nonObjectJwk = { '0': 'x', kty: undefined };
    const keySets: Array<[string, ReadonlyArray<RawJwk>]> = [
      ['empty', []],
      ['bare without kid', [bare]],
      ['bare with kid', [{ ...bare, kid: 'key-1' }]],
      ['wrong kid', [{ ...bare, kid: 'key-2' }]],
      ['two with the same kid', [goodJwk, { ...otherJwk, kid: 'key-1' }]],
      ['two without kid', [bare, { ...otherJwk, kid: undefined }]],
      ['other key first', [{ ...otherJwk, kid: 'key-2' }, goodJwk]],
      ['use enc', [{ ...goodJwk, use: 'enc' }]],
      ['use sig', [{ ...goodJwk, use: 'sig' }]],
      ['use number', [{ ...goodJwk, use: 5 }]],
      ['use null', [{ ...goodJwk, use: null }]],
      ['alg RS512', [{ ...goodJwk, alg: 'RS512' }]],
      ['alg number', [{ ...goodJwk, alg: 5 }]],
      ['alg null', [{ ...goodJwk, alg: null }]],
      ['alg absent', [{ ...goodJwk, alg: undefined }]],
      ['key_ops verify', [{ ...goodJwk, key_ops: ['verify'] }]],
      ['key_ops sign', [{ ...goodJwk, key_ops: ['sign'] }]],
      ['key_ops sign and verify', [{ ...goodJwk, key_ops: ['sign', 'verify'] }]],
      ['key_ops duplicates', [{ ...goodJwk, key_ops: ['verify', 'verify'] }]],
      ['key_ops string', [{ ...goodJwk, key_ops: 'verify' }]],
      ['key_ops numbers', [{ ...goodJwk, key_ops: [1] }]],
      ['key_ops empty', [{ ...goodJwk, key_ops: [] }]],
      ['ext true', [{ ...goodJwk, ext: true }]],
      ['ext false', [{ ...goodJwk, ext: false }]],
      ['ext text', [{ ...goodJwk, ext: 'yes' }]],
      ['ext number', [{ ...goodJwk, ext: 1 }]],
      ['kid number', [{ ...goodJwk, kid: 5 }]],
      ['kid null', [{ ...goodJwk, kid: null }]],
      ['extra members', [extraMembersJwk]],
      ['private key', [privateJwk]],
      ['private members on a public key', [{ ...goodJwk, d: 'AAAA' }]],
      ['ec key only', [ecJwk]],
      ['ec key and rsa', [ecJwk, goodJwk]],
      ['oct key', [{ kty: 'oct', k: 'AAAA', kid: 'key-1' }]],
      ['unknown kty', [{ kty: 'XYZ', kid: 'key-1' }]],
      ['small rsa key', [{ ...smallJwk, kid: 'key-1' }]],
      ['malformed n', [{ ...goodJwk, n: '***' }]],
      ['missing n', [{ ...goodJwk, n: undefined }]],
      ['missing e', [{ ...goodJwk, e: undefined }]],
      [
        'n not canonical',
        [
          {
            ...goodJwk,
            n: `${String(goodJwk.n).slice(0, -1)}${String(goodJwk.n).slice(-1) === 'A' ? 'B' : 'A'}`,
          },
        ],
      ],
      ['e is 3', [{ ...goodJwk, e: 'Aw' }]],
      ['kty lowercase', [{ ...goodJwk, kty: 'rsa' }]],
      ['non-object member', [goodJwk, nonObjectJwk]],
    ];
    for (const [label, keys] of keySets) {
      add('key-set', `${kind} key set ${label}`, kind, { keys: withoutUndefined(keys) });
    }

    add('key-set', `${kind} no kid in the token, one key`, kind, {
      header: { kid: undefined },
    });
    add('key-set', `${kind} no kid in the token, two keys`, kind, {
      header: { kid: undefined },
      keys: [goodJwk, { ...otherJwk, kid: 'key-2' }],
    });
    add('key-set', `${kind} no kid in the token, key without kid`, kind, {
      header: { kid: undefined },
      keys: withoutUndefined([{ ...goodJwk, kid: undefined }]),
    });
    add('key-set', `${kind} kid of another key`, kind, {
      header: { kid: 'key-2' },
      keys: [goodJwk, { ...otherJwk, kid: 'key-2' }],
    });
  }

  // Samples of two defects at once, to compare the reason that wins.
  const claimMutators: Array<[string, (claims: TestBag) => void]> = [
    ['no events', (claims) => delete claims.events],
    ['nonce', (claims) => Object.assign(claims, { nonce: 'n' })],
    ['sub=5', (claims) => Object.assign(claims, { sub: 5 })],
    ['sid=5', (claims) => Object.assign(claims, { sid: 5 })],
    ['jti=5', (claims) => Object.assign(claims, { jti: 5 })],
    ['jti empty', (claims) => Object.assign(claims, { jti: '' })],
    [
      'no sub or sid',
      (claims) => {
        delete claims.sub;
        delete claims.sid;
      },
    ],
    ['wrong aud', (claims) => Object.assign(claims, { aud: 'nobody' })],
    ['wrong iss', (claims) => Object.assign(claims, { iss: 'https://evil.example' })],
    ['expired', (claims) => Object.assign(claims, { exp: t - 1000 })],
    ['future nbf', (claims) => Object.assign(claims, { nbf: t + 1000 })],
    ['old iat', (claims) => Object.assign(claims, { iat: t - 5000, exp: t + 100 })],
    ['exp=text', (claims) => Object.assign(claims, { exp: 'x' })],
    ['iat=text', (claims) => Object.assign(claims, { iat: 'x' })],
    ['sub other', (claims) => Object.assign(claims, { sub: 'other-client' })],
  ];
  for (let index = 0; index < 700; index += 1) {
    const kind: Kind = random() < 0.5 ? 'auth0' : 'okta';
    const first = claimMutators[Math.floor(random() * claimMutators.length)];
    const second = claimMutators[Math.floor(random() * claimMutators.length)];
    if (first === undefined || second === undefined) {
      continue;
    }

    const claims = claimsFor(kind);
    first[1](claims);
    second[1](claims);
    add(
      'pair',
      `${kind} ${first[0]} + ${second[0]}`,
      kind,
      random() < 0.3 ? { claims, header: { typ: 'at+jwt' } } : { claims },
    );
  }

  // Random combinations of one to three mutations, tagged with the families they come from.
  type Draft = {
    header: TestBag;
    claims: TestBag;
    keys: Array<RawJwk>;
    tweak: ((token: string) => string) | null;
    signWith: CryptoKey;
  };
  type Mutation = { label: string; family: string; apply: (draft: Draft, kind: Kind) => void };
  const mutations: Array<Mutation> = [];
  for (const claim of ['iss', 'aud', 'sub', 'iat', 'exp', 'nbf', 'jti', 'sid', 'events', 'nonce']) {
    mutations.push({
      label: `${claim} removed`,
      family: `claim-${claim}`,
      apply: (draft) => {
        delete draft.claims[claim];
      },
    });
    for (const [label, value] of values) {
      const family =
        isRaw(value) && ['iat', 'exp', 'nbf'].includes(claim)
          ? 'payload-infinite-time'
          : `claim-${claim}`;
      mutations.push({
        label: `${claim}=${label}`,
        family,
        apply: (draft) => void (draft.claims[claim] = value),
      });
    }
  }

  for (const offset of [-5000, -661, -361, -61, -1, 1, 61, 361, 661, 5000]) {
    mutations.push(
      {
        label: `exp=t${offset}`,
        family: 'time-exp',
        apply: (draft) => void (draft.claims.exp = t + offset),
      },
      {
        label: `iat=t${offset}`,
        family: 'time-iat',
        apply: (draft) => void (draft.claims.iat = t + offset),
      },
      {
        label: `nbf=t${offset}`,
        family: 'time-nbf',
        apply: (draft) => void (draft.claims.nbf = t + offset),
      },
    );
  }

  for (const member of ['alg', 'typ', 'kid', 'cty', 'crit', 'b64', 'jku', 'x5c', 'extra']) {
    for (const [label, value] of headerValues()) {
      const family = headerValueFamilyWithCrit(member, value);
      mutations.push({
        label: `header ${member}=${label}`,
        family,
        apply: (draft) => void (draft.header[member] = value),
      });
    }
  }

  mutations.push(
    {
      label: 'crit b64 twice',
      family: 'header-crit-b64',
      apply: (draft) => void Object.assign(draft.header, { crit: ['b64', 'b64'], b64: true }),
    },
    {
      label: 'other key signs',
      family: 'signature',
      apply: (draft) => void (draft.signWith = other.privateKey),
    },
    {
      label: 'signature flip',
      family: 'signature',
      apply: (draft) =>
        void (draft.tweak = (token) => {
          const [h, p, s] = splitCompactToken(token);
          const bytes = Buffer.from(s, 'base64url');
          bytes[5] = (bytes[5] ?? 0) ^ 1;
          return `${h}.${p}.${bytes.toString('base64url')}`;
        }),
    },
    {
      label: 'signature noncanonical',
      family: 'signature-noncanonical-base64',
      apply: (draft) =>
        void (draft.tweak = (token) => {
          const last = token.slice(-1);
          const index = alphabet.indexOf(last);
          return `${token.slice(0, -1)}${alphabet[(index & ~3) | ((index + 1) & 3)] ?? 'A'}`;
        }),
    },
    {
      label: 'signature cut',
      family: 'signature',
      apply: (draft) => void (draft.tweak = (token) => token.slice(0, -8)),
    },
    {
      label: 'extra segment',
      family: 'structure',
      apply: (draft) => void (draft.tweak = (token) => `${token}.x`),
    },
    {
      label: 'padding',
      family: 'structure',
      apply: (draft) => void (draft.tweak = (token) => `${token}=`),
    },
  );
  const draftKeySets: Array<[string, Array<RawJwk>]> = [
    ['key set empty', []],
    ['key set other', [{ ...otherJwk, kid: 'key-1' }]],
    ['key set two same kid', [goodJwk, { ...otherJwk, kid: 'key-1' }]],
    ['key set ext text', [{ ...goodJwk, ext: 'yes' }]],
    ['key set key_ops sign', [{ ...goodJwk, key_ops: ['sign', 'verify'] }]],
    ['key set use enc', [{ ...goodJwk, use: 'enc' }]],
    ['key set alg RS512', [{ ...goodJwk, alg: 'RS512' }]],
    ['key set ec', [ecJwk]],
    ['key set small', [{ ...smallJwk, kid: 'key-1' }]],
    ['key set private', [privateJwk]],
  ];
  for (const [label, keysForDraft] of draftKeySets) {
    mutations.push({
      label,
      family: 'key-set',
      apply: (draft) => void (draft.keys = keysForDraft),
    });
  }

  for (let index = 0; index < 4000; index += 1) {
    const kind: Kind = random() < 0.5 ? 'auth0' : 'okta';
    const draft: Draft = {
      header: { ...headerFor(kind) },
      claims: claimsFor(kind),
      keys: [goodJwk],
      tweak: null,
      signWith: rsa.privateKey,
    };
    const picked: Array<Mutation> = [];
    for (let count = 1 + Math.floor(random() * 3); count > 0; count -= 1) {
      const mutation = mutations[Math.floor(random() * mutations.length)];
      if (mutation !== undefined) {
        mutation.apply(draft, kind);
        picked.push(mutation);
      }
    }

    const encodedHeader = b64u(stringify(draft.header));
    const encodedPayload = b64u(stringify(draft.claims));
    const signingKey = draft.signWith;
    const tweak = draft.tweak;
    const keys = withoutUndefined(draft.keys);
    const name = `${kind} ${picked.map((mutation) => mutation.label).join(' + ')}`;
    const from = picked.map((mutation) => mutation.family);
    pending.push(
      sign(encodedHeader, encodedPayload, signingKey).then((token) => ({
        family: 'fuzz',
        name,
        kind,
        token: tweak === null ? token : tweak(token),
        keys,
        from,
      })),
    );
  }

  return Promise.all(pending);
}

/**
 * Names the mutation family of a header member set to `value`: `b64`, a non-string `cty`, and
 * non-finite numbers each get their own family.
 */
function headerValueFamily(member: string, value: unknown): string {
  if (member === 'b64') {
    return 'header-b64-ignored';
  }

  if (member === 'cty' && typeof value !== 'string' && value !== undefined) {
    return 'header-typed-member';
  }

  if (isRaw(value)) {
    return 'header-nonfinite-member';
  }

  return `header-${member}`;
}

/**
 * Like `headerValueFamily`, for the fuzz pass that also files a `crit` list of `b64` alone under
 * its own family.
 */
function headerValueFamilyWithCrit(member: string, value: unknown): string {
  if (member === 'b64') {
    return 'header-b64-ignored';
  }

  if (member === 'cty' && typeof value !== 'string') {
    return 'header-typed-member';
  }

  if (isRaw(value)) {
    return 'header-nonfinite-member';
  }

  if (member === 'crit' && Array.isArray(value) && value.every((name) => name === 'b64')) {
    return 'header-crit-b64';
  }

  return `header-${member}`;
}

/**
 * Header values tried on each header member of the fuzz.
 */
function headerValues(): Array<[string, TestJson]> {
  return [
    ['null', null],
    ['true', true],
    ['zero', 0],
    ['text', 'x'],
    ['empty', ''],
    ['array', ['x']],
    ['object', { a: 1 }],
    ['infinite', raw('1e999')],
    ['jwt', 'JWT'],
    ['at+jwt', 'at+jwt'],
    ['okta', GLOBAL_TOKEN_REVOCATION_TYPE],
    ['RS512', 'RS512'],
    ['none', 'none'],
    ['crit b64', ['b64']],
    ['crit exp', ['exp']],
  ];
}

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/**
 * A fresh valid token of a kind.
 */
async function buildOne(kind: Kind): Promise<string> {
  return sign(b64u(stringify(headerFor(kind))), b64u(stringify(claimsFor(kind))));
}

/**
 * Runs the reference verifier on a case.
 */
async function runReference(entry: Case): Promise<ReferenceOutcome> {
  const getKey = referenceKeys(entry.keys);
  return entry.kind === 'auth0'
    ? referenceVerifyAuth0({ token: entry.token, issuer: auth0Issuer, clientId, getKey, now })
    : referenceVerifyOkta({
        token: entry.token,
        issuer: oktaIssuer,
        endpointUrl,
        clientId,
        getKey,
        now,
      });
}

/**
 * Runs the verifier under test on a case.
 */
async function runCurrent(entry: Case): Promise<ReferenceOutcome> {
  let keys: KeyResolver;
  try {
    keys = await runRaw(makeKeyResolver(entry.keys), Layer.empty);
  } catch (error) {
    throw new Error(`could not build the key set of ${entry.name}: ${String(error)}`, {
      cause: error,
    });
  }

  const effect =
    entry.kind === 'auth0'
      ? verifyAuth0LogoutToken({ token: entry.token, issuer: auth0Issuer, clientId, keys, now })
      : verifyOktaRevocationToken({
          token: entry.token,
          issuer: oktaIssuer,
          endpointUrl,
          clientId,
          keys,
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

beforeAll(async () => {
  [rsa, other, small, ec] = await Promise.all([
    generateRsaKeyPair(2048),
    generateRsaKeyPair(2048),
    generateRsaKeyPair(1024),
    crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']),
  ]);
  goodJwk = {
    ...(await crypto.subtle.exportKey('jwk', rsa.publicKey)),
    kid: 'key-1',
    alg: 'RS256',
    use: 'sig',
  };
  otherJwk = {
    ...(await crypto.subtle.exportKey('jwk', other.publicKey)),
    kid: 'key-2',
    alg: 'RS256',
  };
  smallJwk = { ...(await crypto.subtle.exportKey('jwk', small.publicKey)), alg: 'RS256' };
  ecJwk = { ...(await crypto.subtle.exportKey('jwk', ec.publicKey)), kid: 'key-1' };
  privateJwk = {
    ...(await crypto.subtle.exportKey('jwk', rsa.privateKey)),
    kid: 'key-1',
    alg: 'RS256',
    use: 'sig',
  };
});

describe('logout-token verifier against the jose reference', () => {
  it(
    'agrees on every case, except the documented stricter families',
    { timeout: 180_000 },
    async () => {
      const corpus = await buildCorpus();
      const totals = {
        cases: 0,
        bothAccept: 0,
        bothReject: 0,
        sameReason: 0,
        onlyOldAccepts: 0,
        onlyNewAccepts: 0,
        differentReason: 0,
        documentedReasonOrder: 0,
      };
      const divergences = new Map<string, { count: number; examples: Array<string> }>();
      const unexplained: Array<string> = [];

      const evaluated = await Promise.all(
        corpus.map(async (entry) => ({
          entry,
          old: await runReference(entry),
          current: await runCurrent(entry),
        })),
      );
      for (const { entry, old, current } of evaluated) {
        totals.cases += 1;
        let label: string | null = null;
        let documented = false;
        if (old.ok && current.ok) {
          totals.bothAccept += 1;
          if (JSON.stringify(old.claims) !== JSON.stringify(current.claims)) {
            label = 'claims differ';
          }
        } else if (!old.ok && !current.ok) {
          totals.bothReject += 1;
          if (old.error === current.error) {
            totals.sameReason += 1;
          } else {
            totals.differentReason += 1;
            label = `reason ${old.error} -> ${current.error}`;
            // The new verifier refused the token earlier (a stricter family), or it checks the
            // type of `sub` and `jti` before the values of the other claims, so the reason of the
            // first defect differs.
            const families = entry.from ?? [entry.family];
            if (
              (current.error === 'verification_failed' &&
                families.some((family) => family in stricter)) ||
              ((current.error === 'invalid_claims' || current.error === 'invalid_subject') &&
                claimTypeFirst.test(entry.name))
            ) {
              totals.documentedReasonOrder += 1;
              documented = true;
            }
          }
        } else if (old.ok) {
          totals.onlyOldAccepts += 1;
          label = 'only the reference accepts';
        } else {
          totals.onlyNewAccepts += 1;
          label = 'ONLY THE NEW VERIFIER ACCEPTS';
        }

        if (label !== null) {
          const key = `${entry.family} | ${label}`;
          const bucket = divergences.get(key) ?? { count: 0, examples: [] };
          bucket.count += 1;
          if (bucket.examples.length < 4) {
            bucket.examples.push(
              `${entry.name}: ${JSON.stringify(old)} vs ${JSON.stringify(current)}`,
            );
          }

          divergences.set(key, bucket);
          const families = entry.from ?? [entry.family];
          documented ||=
            label === 'only the reference accepts' && families.some((family) => family in stricter);
          if (!documented) {
            unexplained.push(
              `${entry.family} | ${entry.name}: ${JSON.stringify(old)} vs ${JSON.stringify(current)}`,
            );
          }
        }
      }

      expect(totals.cases).toBeGreaterThan(6000);
      expect(totals.bothAccept).toBeGreaterThan(1000);
      expect(totals.onlyNewAccepts).toBe(0);
      expect(unexplained).toEqual([]);
    },
  );
});
