import { describe, expect, it } from '@effect/vitest';
import { PublicDns } from '@tarlane/net/effect';
import { Effect, Layer, Schema } from 'effect';
import { beforeAll } from 'vitest';

import type { JsonRecord } from '../runtime/json.ts';

import { isJsonRecord } from '../runtime/json.ts';
import { UpstreamHttp } from '../upstreams/http.ts';
import { OidcKeys, verifyOidcJwt } from './jwt.ts';
import {
  OidcKeys as ReferenceKeys,
  verifyOidcJwt as referenceVerify,
} from './test/jwt-reference.ts';

/**
 * Differential test of the OIDC JWT verifier against the hand-written Web Crypto verifier it
 * replaced (`test/jwt-reference.ts`, an unchanged copy).
 *
 * A seeded corpus of valid tokens and of tokens with one to three defects in the header, the
 * claims, the signature or the key set is run through both, with the same injected JWKS.
 * Accept/reject, the claims of an accepted token and the `reason` of a rejection must agree. The
 * only allowed disagreements are families where the new verifier is stricter ({@link stricter}); it
 * must never accept what the reference rejected.
 */
const audience = 'npm:registry.npmjs.org';
const githubIssuer = 'https://token.actions.githubusercontent.com';
const jwksUri = `${githubIssuer}/.well-known/jwks`;
const now = 1_900_000_000;

/**
 * Characters of each side's JSON shown in an unexplained divergence line.
 */
const UNEXPLAINED_PREVIEW_CHARS = 120;

/**
 * Raw JSON text that `JSON.stringify` cannot produce.
 */
type RawJson = { readonly _tag: 'RawJson'; readonly text: string };

type DiffValue =
  | Schema.Json
  | RawJson
  | undefined
  | ReadonlyArray<DiffValue>
  | { readonly [key: string]: DiffValue };

type DiffRecord = { [key: string]: DiffValue };
type Jwk = { readonly [key: string]: Schema.Json | undefined };
type Pair = { readonly privateKey: CryptoKey; readonly publicJwk: JsonRecord };

/**
 * Constructs a raw JSON marker value.
 */
function rawJson(text: string): RawJson {
  return { _tag: 'RawJson', text };
}

/**
 * Type guard for {@link RawJson} values.
 */
function isRawJson(value: DiffValue): value is RawJson {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_tag' in value &&
    value._tag === 'RawJson' &&
    'text' in value &&
    typeof value.text === 'string'
  );
}

/**
 * One generated case.
 */
type Case = {
  readonly family: string;
  readonly name: string;
  readonly token: string;
  readonly keys: ReadonlyArray<DiffValue>;
  readonly from?: ReadonlyArray<string>;
};

/**
 * Families where the new verifier refuses what the reference accepted.
 */
const stricter = {
  'signature-noncanonical-base64':
    'effect/jose accepts only canonical base64url, so a signature whose unused trailing bits ' +
    'are not zero is refused',
  'header-crit-b64':
    'effect/jose refuses any token whose header has `crit` or `b64`; the reference ignored both',
  'header-typed-member':
    'effect/jose reads `typ` and `cty` as strings and the rest of the header as JSON values; ' +
    'the reference ignored members it does not use',
  'key-small-rsa':
    'effect/jose refuses an RSA key below 2048 bits; Web Crypto imports smaller ones',
  'key-metadata-strict':
    'effect/jose reads the key metadata (`alg`, `use`, `key_ops`, `kid`) with types; the ' +
    'reference passed it to Web Crypto, which ignores wrong types',
  'payload-shape':
    'effect/jose refuses a token whose registered claims have the wrong type before the ' +
    'signature check completes',
} satisfies Record<string, string>;

/**
 * Reasons the new verifier gives when it refuses a token earlier than the reference did: a
 * signature segment that is not canonical base64url, or a header or key it will not read, is
 * malformed rather than a bad signature.
 */
const earlierRefusal = new Set(['malformed token']);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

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

let es: Pair;
let es2: Pair;
let es384: Pair;
let rs: Pair;
let rs2: Pair;
let rsSmall: Pair;
let privateEs: JsonRecord;
let privateRs: JsonRecord;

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
 * Splits a three-part compact JWT string.
 */
function splitThree(token: string): [string, string, string] {
  const [header, payload, signature] = token.split('.');
  if (header === undefined || payload === undefined || signature === undefined) {
    throw new Error('expected compact JWT');
  }

  return [header, payload, signature];
}

/**
 * Generates a key pair and its public JWK.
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
 * Encodes bytes or text as unpadded base64url; JSON values are stringified first.
 */
function b64u(value: Uint8Array | DiffValue): string {
  const bytes =
    value instanceof Uint8Array
      ? value
      : new TextEncoder().encode(typeof value === 'string' ? value : stringify(value));
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/**
 * Decodes an unpadded base64url string into bytes.
 */
function decodeBase64Url(value: string): Uint8Array {
  const base64 = value.replaceAll('-', '+').replaceAll('_', '/');
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes;
}

/**
 * Serialises a value, writing {@link RawJson} members as given and dropping `undefined` members.
 */
function stringify(value: DiffValue): string {
  if (isRawJson(value)) {
    return value.text;
  }

  if (Array.isArray(value)) {
    return `[${value.map(stringify).join(',')}]`;
  }

  if (typeof value === 'object' && value !== null) {
    return `{${Object.entries(value)
      .filter(([, member]) => member !== undefined)
      .map(([key, member]) => `${JSON.stringify(key)}:${stringify(member)}`)
      .join(',')}}`;
  }

  return JSON.stringify(value);
}

/**
 * Valid GitHub claims.
 */
function claimsFor(overrides: DiffRecord = {}) {
  return {
    iss: githubIssuer,
    sub: 'repo:tarlane-dev/registry',
    aud: audience,
    exp: now + 300,
    iat: now - 30,
    nbf: now - 30,
    jti: 'jwt-id',
    repository: 'tarlane-dev/registry',
    ...overrides,
  };
}

/**
 * Drops members set to `undefined`, which a JSON document cannot hold.
 */
function withoutUndefined(key: Jwk): Jwk {
  return Object.fromEntries(Object.entries(key).filter(([, member]) => member !== undefined));
}

/**
 * Categorizes a header mutation into its differential family.
 */
function headerFamily(member: string, value: DiffValue): string {
  if ((member === 'crit' || member === 'b64') && value !== undefined) {
    return 'header-crit-b64';
  }

  if ((member === 'typ' || member === 'cty') && value !== undefined && typeof value !== 'string') {
    return 'header-typed-member';
  }

  if (isRawJson(value)) {
    return 'header-typed-member';
  }

  return `header-${member}`;
}

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/**
 * Builds the corpus.
 */
async function buildCorpus(): Promise<Array<Case>> {
  const tasks: Array<Promise<Case>> = [];
  const random = seeded(20_261_111);
  const pairs: Array<[string, Pair]> = [
    ['es', es],
    ['rs', rs],
  ];
  const algOf = (pair: Pair) => (pair.publicJwk.kty === 'RSA' ? 'RS256' : 'ES256');
  const jwkOf = (pair: Pair, extra: Jwk = {}): Jwk =>
    withoutUndefined({ ...pair.publicJwk, kid: 'kid-1', ...extra });

  type Draft = {
    header: DiffRecord;
    claims: DiffRecord;
    keys: Array<DiffValue>;
    tweak: ((token: string) => string) | null;
    signWith: Pair;
    pair: Pair;
  };
  type Mutation = { label: string; family: string; apply: (draft: Draft) => void };

  const finish = async (draft: Draft): Promise<string> => {
    const alg = algOf(draft.pair);
    const input = `${b64u({ typ: 'JWT', alg, kid: 'kid-1', ...draft.header })}.${b64u(draft.claims)}`;
    const raw = new Uint8Array(
      await crypto.subtle.sign(
        algOf(draft.signWith) === 'RS256'
          ? { name: 'RSASSA-PKCS1-v1_5' }
          : { name: 'ECDSA', hash: 'SHA-256' },
        draft.signWith.privateKey,
        new TextEncoder().encode(input),
      ),
    );
    const token = `${input}.${b64u(raw)}`;
    return draft.tweak === null ? token : draft.tweak(token);
  };
  const draftFor = (pair: Pair): Draft => ({
    header: {},
    claims: claimsFor(),
    keys: [jwkOf(pair)],
    tweak: null,
    signWith: pair,
    pair,
  });
  const pushCase = (entry: Case) => {
    tasks.push(Promise.resolve(entry));
  };
  const add = (
    family: string,
    name: string,
    pair: Pair,
    mutate: (draft: Draft) => void = () => undefined,
  ) => {
    const draft = draftFor(pair);
    mutate(draft);
    tasks.push(finish(draft).then((token) => ({ family, name, token, keys: draft.keys })));
  };

  const signInput = async (pair: Pair, input: string): Promise<string> => {
    const raw = new Uint8Array(
      await crypto.subtle.sign(
        algOf(pair) === 'RS256'
          ? { name: 'RSASSA-PKCS1-v1_5' }
          : { name: 'ECDSA', hash: 'SHA-256' },
        pair.privateKey,
        new TextEncoder().encode(input),
      ),
    );
    return `${input}.${b64u(raw)}`;
  };

  const validByPair = await Promise.all(
    pairs.map(async ([, pair]) => splitThree(await finish(draftFor(pair)))),
  );

  const values: Array<[string, DiffValue]> = [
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
    ['infinite', rawJson('1e999')],
    ['negative-infinite', rawJson('-1e999')],
  ];
  const headerOnlyValues: Array<[string, DiffValue]> = [
    ['jwt', 'JWT'],
    ['at+jwt', 'at+jwt'],
    ['ES256', 'ES256'],
    ['RS256', 'RS256'],
    ['ES384', 'ES384'],
    ['HS256', 'HS256'],
    ['none', 'none'],
    ['crit b64', ['b64']],
    ['crit exp', ['exp']],
  ];

  for (const [pairIndex, [pairName, pair]] of pairs.entries()) {
    add('valid', `${pairName} valid`, pair);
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
      'extra',
    ]) {
      add(
        headerFamily(member, undefined),
        `${pairName} header ${member} removed`,
        pair,
        (draft) => void (draft.header[member] = undefined),
      );
      for (const [label, value] of [...values, ...headerOnlyValues]) {
        add(
          headerFamily(member, value),
          `${pairName} header ${member}=${label}`,
          pair,
          (draft) => void (draft.header[member] = value),
        );
      }
    }

    for (const claim of ['iss', 'sub', 'aud', 'exp', 'iat', 'nbf', 'jti', 'repository']) {
      add(
        `claim-${claim}`,
        `${pairName} ${claim} removed`,
        pair,
        (draft) => void (draft.claims[claim] = undefined),
      );
      for (const [label, value] of values) {
        add(
          `claim-${claim}`,
          `${pairName} ${claim}=${label}`,
          pair,
          (draft) => void (draft.claims[claim] = value),
        );
      }
    }

    for (const offset of [-3600, -61, -60, -59, -1, 0, 1, 59, 60, 61, 3600]) {
      add(
        'time',
        `${pairName} exp=${offset}`,
        pair,
        (draft) => void (draft.claims.exp = now + offset),
      );
      add(
        'time',
        `${pairName} nbf=${offset}`,
        pair,
        (draft) => void (draft.claims.nbf = now + offset),
      );
      add(
        'time',
        `${pairName} iat=${offset}`,
        pair,
        (draft) => void (draft.claims.iat = now + offset),
      );
    }

    for (const aud of [
      [audience],
      [audience, 'x'],
      ['x', audience],
      ['x'],
      [],
      [audience, 5],
      [audience, ''],
      [audience.toUpperCase()],
    ]) {
      add(
        'audience',
        `${pairName} aud=${JSON.stringify(aud)}`,
        pair,
        (draft) => void (draft.claims.aud = aud),
      );
    }

    // Structure and encoding.
    const valid = validByPair[pairIndex];
    if (valid === undefined) {
      throw new Error('missing valid token for pair');
    }

    const structural: Array<[string, string]> = [
      ['two segments', `${valid[0]}.${valid[1]}`],
      ['four segments', `${valid.join('.')}.x`],
      ['trailing dot', `${valid.join('.')}.`],
      ['leading dot', `.${valid.join('.')}`],
      ['empty payload', `${valid[0]}..${valid[2]}`],
      ['empty signature', `${valid[0]}.${valid[1]}.`],
      ['whitespace around', ` ${valid.join('.')} `],
      ['padded header', `${valid[0]}==.${valid[1]}.${valid[2]}`],
      ['padded payload', `${valid[0]}.${valid[1]}==.${valid[2]}`],
      ['padded signature', `${valid[0]}.${valid[1]}.${valid[2]}=`],
      [
        'standard alphabet',
        `${valid[0]}.${valid[1]}.${valid[2].replaceAll('-', '+').replaceAll('_', '/')}+`,
      ],
      ['bearer prefix', `Bearer ${valid.join('.')}`],
      ['unicode in signature', `${valid.join('.')}é`],
    ];
    for (const [label, token] of structural) {
      pushCase({ family: 'structure', name: `${pairName} ${label}`, token, keys: [jwkOf(pair)] });
    }

    // Signature mutations.
    const signature = decodeBase64Url(valid[2]);
    for (const position of [0, 1, 7, 31, 32, 63]) {
      const flipped = signature.slice();
      flipped[position] = (flipped[position] ?? 0) ^ 0x80;
      pushCase({
        family: 'signature',
        name: `${pairName} signature byte ${position} flipped`,
        token: `${valid[0]}.${valid[1]}.${b64u(flipped)}`,
        keys: [jwkOf(pair)],
      });
    }

    for (const length of [0, 1, 32, 63, 64, 100, 255]) {
      pushCase({
        family: 'signature',
        name: `${pairName} signature cut to ${length}`,
        token: `${valid[0]}.${valid[1]}.${b64u(signature.subarray(0, length))}`,
        keys: [jwkOf(pair)],
      });
    }

    for (const extra of [1, 2, 3]) {
      const extended = new Uint8Array(signature.length + extra);
      extended.set(signature);
      pushCase({
        family: 'signature',
        name: `${pairName} signature plus ${extra}`,
        token: `${valid[0]}.${valid[1]}.${b64u(extended)}`,
        keys: [jwkOf(pair)],
      });
    }

    const lastIndex = alphabet.indexOf(valid[2].slice(-1));
    for (const delta of [1, 2, 3]) {
      const changed = alphabet[(lastIndex & ~3) | ((lastIndex + delta) & 3)] ?? 'A';
      pushCase({
        family: 'signature-noncanonical-base64',
        name: `${pairName} signature last char ${delta}`,
        token: `${valid[0]}.${valid[1]}.${valid[2].slice(0, -1)}${changed}`,
        keys: [jwkOf(pair)],
      });
    }

    add(
      'signature',
      `${pairName} signed by another key`,
      pair,
      (draft) => void (draft.signWith = pair === es ? es2 : rs2),
    );
    add('signature', `${pairName} signed by another key and published`, pair, (draft) => {
      draft.signWith = pair === es ? es2 : rs2;
      draft.keys = [jwkOf(pair === es ? es2 : rs2)];
    });

    // Payload shapes (signed).
    const payloadShapes: Array<[string, string]> = [
      ['not json', 'not json'],
      ['array', '[]'],
      ['string', '"x"'],
      ['null', 'null'],
      ['number', '1'],
      ['trailing garbage', `${stringify(claimsFor())} x`],
      ['trailing whitespace', `${stringify(claimsFor())}  \n`],
      ['bom', `﻿${stringify(claimsFor())}`],
      [
        'duplicate exp, last expired',
        stringify(claimsFor()).replace(/\}$/, `,"exp":${now - 9999}}`),
      ],
      [
        'duplicate exp, first expired',
        stringify(claimsFor()).replace(/^\{/, `{"exp":${now - 9999},`),
      ],
      ['__proto__ member', stringify(claimsFor()).replace(/\}$/, ',"__proto__":{"x":1}}')],
      [
        'unicode escapes in a name',
        stringify(claimsFor()).replace('"iss"', String.raw`"\u0069ss"`),
      ],
      ['lone surrogate', stringify(claimsFor()).replace(/\}$/, String.raw`,"x":"\ud800"}`)],
      [
        'deep nesting',
        stringify(claimsFor()).replace(/\}$/, `,"x":${'['.repeat(200)}${']'.repeat(200)}}`),
      ],
    ];
    for (const [label, text] of payloadShapes) {
      const input = `${b64u({ typ: 'JWT', alg: algOf(pair), kid: 'kid-1' })}.${b64u(text)}`;
      tasks.push(
        signInput(pair, input).then((token) => ({
          family: 'payload-text',
          name: `${pairName} payload ${label}`,
          token,
          keys: [jwkOf(pair)],
        })),
      );
    }

    for (const bytes of [[0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]]) {
      const input = `${b64u({ typ: 'JWT', alg: algOf(pair), kid: 'kid-1' })}.${b64u(new Uint8Array(bytes))}`;
      tasks.push(
        signInput(pair, input).then((token) => ({
          family: 'payload-text',
          name: `${pairName} payload invalid utf-8`,
          token,
          keys: [jwkOf(pair)],
        })),
      );
    }

    // Key sets.
    const ecOther = pair === es ? rs : es;
    const keySets: Array<[string, string, Array<DiffValue>]> = [
      ['key-set', 'empty', []],
      ['key-set', 'wrong kid', [jwkOf(pair, { kid: 'kid-2' })]],
      ['key-set', 'kid case', [jwkOf(pair, { kid: 'KID-1' })]],
      ['key-set', 'no kid', [jwkOf(pair, { kid: undefined })]],
      ['key-set', 'duplicate kid, right first', [jwkOf(pair), jwkOf(ecOther)]],
      ['key-set', 'duplicate kid, wrong first', [jwkOf(ecOther), jwkOf(pair)]],
      ['key-set', 'duplicate kid, same type', [jwkOf(pair), jwkOf(pair === es ? es2 : rs2)]],
      [
        'key-set',
        'duplicate kid, other first same type',
        [jwkOf(pair === es ? es2 : rs2), jwkOf(pair)],
      ],
      ['key-set', 'alg other', [jwkOf(pair, { alg: pair === es ? 'RS256' : 'ES256' })]],
      ['key-set', 'alg absent', [jwkOf(pair, { alg: undefined })]],
      ['key-metadata-strict', 'alg number', [jwkOf(pair, { alg: 5 })]],
      ['key-metadata-strict', 'alg null', [jwkOf(pair, { alg: null })]],
      ['key-set', 'use sig', [jwkOf(pair, { use: 'sig' })]],
      ['key-set', 'use enc', [jwkOf(pair, { use: 'enc' })]],
      ['key-metadata-strict', 'use number', [jwkOf(pair, { use: 5 })]],
      ['key-metadata-strict', 'use null', [jwkOf(pair, { use: null })]],
      ['key-set', 'key_ops verify', [jwkOf(pair, { key_ops: ['verify'] })]],
      ['key-set', 'key_ops sign', [jwkOf(pair, { key_ops: ['sign'] })]],
      ['key-set', 'key_ops sign and verify', [jwkOf(pair, { key_ops: ['sign', 'verify'] })]],
      ['key-set', 'key_ops verify and encrypt', [jwkOf(pair, { key_ops: ['verify', 'encrypt'] })]],
      ['key-set', 'key_ops duplicates', [jwkOf(pair, { key_ops: ['verify', 'verify'] })]],
      ['key-set', 'key_ops empty', [jwkOf(pair, { key_ops: [] })]],
      ['key-metadata-strict', 'key_ops string', [jwkOf(pair, { key_ops: 'verify' })]],
      ['key-metadata-strict', 'key_ops numbers', [jwkOf(pair, { key_ops: [1] })]],
      ['key-set', 'ext true', [jwkOf(pair, { ext: true })]],
      ['key-set', 'ext false', [jwkOf(pair, { ext: false })]],
      ['key-set', 'ext text', [jwkOf(pair, { ext: 'yes' })]],
      ['key-set', 'ext number', [jwkOf(pair, { ext: 1 })]],
      [
        'key-set',
        'extra members',
        [jwkOf(pair, { x5c: ['AAAA'], x5t: 'x', x5u: 'https://evil.example/', custom: { a: 1 } })],
      ],
      ['key-set', 'private key', [{ ...(pair === es ? privateEs : privateRs), kid: 'kid-1' }]],
      ['key-set', 'private member on a public key', [jwkOf(pair, { d: 'AAAA' })]],
      ['key-set', 'oct key', [{ kty: 'oct', k: 'AAAA', kid: 'kid-1' }]],
      ['key-set', 'unknown kty', [{ kty: 'XYZ', kid: 'kid-1' }]],
      [
        'key-set',
        'kty lowercase',
        [
          jwkOf(pair, {
            kty: typeof pair.publicJwk.kty === 'string' ? pair.publicJwk.kty.toLowerCase() : '',
          }),
        ],
      ],
      ['key-set', 'other type, no alg', [jwkOf(ecOther, { alg: undefined })]],
      ['key-set', 'other curve', [jwkOf(es384, { alg: undefined })]],
      ['key-set', 'other curve with alg', [jwkOf(es384, { alg: 'ES384' })]],
      ['key-set', 'malformed x/n', [jwkOf(pair, { x: '***', n: '***' })]],
      [
        'key-set',
        'missing key material',
        [withoutUndefined({ kid: 'kid-1', kty: pair.publicJwk.kty, crv: pair.publicJwk.crv })],
      ],
      ['key-set', 'e is 3', [jwkOf(pair, { e: 'Aw' })]],
      ['key-set', 'non-object members first', ['junk', null, 5, [], jwkOf(pair)]],
      ['key-metadata-strict', 'kid number', [jwkOf(pair, { kid: 5 })]],
    ];
    for (const [family, label, keys] of keySets) {
      pushCase({ family, name: `${pairName} key set ${label}`, token: valid.join('.'), keys });
    }

    if (pair === rs) {
      const input = `${b64u({ typ: 'JWT', alg: 'RS256', kid: 'kid-1' })}.${b64u(claimsFor())}`;
      tasks.push(
        signInput(rsSmall, input).then((token) => ({
          family: 'key-small-rsa',
          name: 'rs signed by a 1024 bit key that is published',
          token,
          keys: [jwkOf(rsSmall)],
        })),
      );
    }
  }

  // Random combinations of one to three mutations.
  const mutations: Array<Mutation> = [];
  for (const member of ['alg', 'typ', 'kid', 'cty', 'crit', 'b64', 'jku', 'x5c', 'extra']) {
    for (const [label, value] of [...values.slice(0, 12), ...headerOnlyValues]) {
      mutations.push({
        label: `header ${member}=${label}`,
        family: headerFamily(member, value),
        apply: (draft) => void (draft.header[member] = value),
      });
    }
  }

  for (const claim of ['iss', 'sub', 'aud', 'exp', 'iat', 'nbf', 'jti']) {
    for (const [label, value] of values.slice(0, 12)) {
      mutations.push({
        label: `${claim}=${label}`,
        family: `claim-${claim}`,
        apply: (draft) => void (draft.claims[claim] = value),
      });
    }

    mutations.push({
      label: `${claim} removed`,
      family: `claim-${claim}`,
      apply: (draft) => void (draft.claims[claim] = undefined),
    });
  }

  for (const offset of [-3600, -61, -1, 1, 61, 3600]) {
    mutations.push(
      {
        label: `exp=${offset}`,
        family: 'time',
        apply: (draft) => void (draft.claims.exp = now + offset),
      },
      {
        label: `nbf=${offset}`,
        family: 'time',
        apply: (draft) => void (draft.claims.nbf = now + offset),
      },
      {
        label: `iat=${offset}`,
        family: 'time',
        apply: (draft) => void (draft.claims.iat = now + offset),
      },
    );
  }

  mutations.push(
    {
      label: 'other key signs',
      family: 'signature',
      apply: (draft) => void (draft.signWith = draft.pair === es ? es2 : rs2),
    },
    {
      label: 'signature flip',
      family: 'signature',
      apply: (draft) =>
        void (draft.tweak = (token) => {
          const [h, p, s] = splitThree(token);
          const bytes = decodeBase64Url(s);
          bytes[5] = (bytes[5] ?? 0) ^ 1;
          return `${h}.${p}.${b64u(bytes)}`;
        }),
    },
    {
      label: 'signature noncanonical',
      family: 'signature-noncanonical-base64',
      apply: (draft) =>
        void (draft.tweak = (token) => {
          const index = alphabet.indexOf(token.slice(-1));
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
  const keyMutations: Array<[string, string, (draft: Draft) => Array<DiffValue>]> = [
    ['key set empty', 'key-set', () => []],
    ['key set other signer', 'key-set', (draft) => [jwkOf(draft.pair === es ? es2 : rs2)]],
    [
      'key set duplicate',
      'key-set',
      (draft) => [jwkOf(draft.pair), jwkOf(draft.pair === es ? es2 : rs2)],
    ],
    ['key set use enc', 'key-set', (draft) => [jwkOf(draft.pair, { use: 'enc' })]],
    [
      'key set key_ops sign',
      'key-set',
      (draft) => [jwkOf(draft.pair, { key_ops: ['sign', 'verify'] })],
    ],
    [
      'key set alg other',
      'key-set',
      (draft) => [jwkOf(draft.pair, { alg: draft.pair === es ? 'RS256' : 'ES256' })],
    ],
    [
      'key set private',
      'key-set',
      (draft) => [{ ...(draft.pair === es ? privateEs : privateRs), kid: 'kid-1' }],
    ],
    [
      'key set wrong type',
      'key-set',
      (draft) => [jwkOf(draft.pair === es ? rs : es, { alg: undefined })],
    ],
    ['key set ext text', 'key-set', (draft) => [jwkOf(draft.pair, { ext: 'yes' })]],
    ['key set alg number', 'key-metadata-strict', (draft) => [jwkOf(draft.pair, { alg: 5 })]],
  ];
  for (const [label, family, keysFor] of keyMutations) {
    mutations.push({ label, family, apply: (draft) => void (draft.keys = keysFor(draft)) });
  }

  for (let index = 0; index < 3000; index += 1) {
    const pair = random() < 0.5 ? es : rs;
    const draft = draftFor(pair);
    const picked: Array<Mutation> = [];
    for (let count = 1 + Math.floor(random() * 3); count > 0; count -= 1) {
      const mutation = mutations[Math.floor(random() * mutations.length)];
      if (mutation !== undefined) {
        mutation.apply(draft);
        picked.push(mutation);
      }
    }

    const name = `${pair === es ? 'es' : 'rs'} ${picked.map((mutation) => mutation.label).join(' + ')}`;
    const from = picked.map((mutation) => mutation.family);
    tasks.push(
      finish(draft).then((token) => ({ family: 'fuzz', name, token, keys: draft.keys, from })),
    );
  }

  return Promise.all(tasks);
}

const upstreamLayer = UpstreamHttp.layer.pipe(
  Layer.provide(PublicDns.layerStatic({}, ['104.16.0.1'])),
);
const verifiersLayer = Layer.mergeAll(ReferenceKeys.layer, OidcKeys.layer).pipe(
  Layer.provide(upstreamLayer),
);

type Outcome =
  | { readonly ok: true; readonly jwt: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Serves the discovery document and the JWKS of a case.
 */
function fetchFor(keys: ReadonlyArray<DiffValue>): typeof fetch {
  return async (url: RequestInfo | URL) => {
    const href = requestUrl(url);
    if (href === `${githubIssuer}/.well-known/openid-configuration`) {
      return Response.json({ jwks_uri: jwksUri });
    }

    return href === jwksUri ? Response.json({ keys }) : new Response('not found', { status: 404 });
  };
}

/**
 * Runs the reference verifier on a case.
 */
function runReference(entry: Case, index: number) {
  return referenceVerify(entry.token, {
    expectedAudience: audience,
    nowSeconds: now,
    fetchJwks: fetchFor(entry.keys),
    cacheKey: `differential-${index}`,
  }).pipe(
    Effect.map((jwt): Outcome => ({ ok: true, jwt: encodeJson(jwt) })),
    Effect.catchTag('OidcJwtError', (error) =>
      Effect.succeed<Outcome>({ ok: false, reason: error.reason }),
    ),
  );
}

/**
 * Runs the current verifier on a case.
 */
function runCurrent(entry: Case, index: number) {
  return verifyOidcJwt(entry.token, {
    expectedAudience: audience,
    nowSeconds: now,
    fetchJwks: fetchFor(entry.keys),
    cacheKey: `differential-${index}`,
  }).pipe(
    Effect.map((jwt): Outcome => ({ ok: true, jwt: encodeJson(jwt) })),
    Effect.catchTag('OidcJwtError', (error) =>
      Effect.succeed<Outcome>({ ok: false, reason: error.reason }),
    ),
  );
}

beforeAll(async () => {
  [es, es2, es384, rs, rs2, rsSmall] = await Promise.all([
    generate('ES256'),
    generate('ES256'),
    generate('ES384'),
    generate('RS256'),
    generate('RS256'),
    generate('RS256', 1024),
  ]);
  privateRs = await exportJwk(rs.privateKey);
  privateEs = await exportJwk(es.privateKey);
});

describe('OIDC JWT verifier against the hand-written reference', () => {
  it.live(
    'agrees on every case, except the documented stricter families',
    () =>
      Effect.gen(function* () {
        const corpus = yield* Effect.promise(buildCorpus);
        const totals = {
          cases: 0,
          bothAccept: 0,
          bothReject: 0,
          sameReason: 0,
          onlyOldAccepts: 0,
          onlyNewAccepts: 0,
          differentReason: 0,
          documentedReasonDifference: 0,
        };
        const unexplained: Array<string> = [];

        yield* Effect.forEach(
          corpus.entries(),
          ([index, entry]) =>
            Effect.gen(function* () {
              const old = yield* runReference(entry, index);
              const current = yield* runCurrent(entry, index);
              totals.cases += 1;
              const families = entry.from ?? [entry.family];
              const strictFamily = families.some((family) => family in stricter);
              let label: string | null = null;
              let documented = false;
              if (old.ok && current.ok) {
                totals.bothAccept += 1;
                // With several defects, a later one can undo an earlier one.
                if (strictFamily && entry.from === undefined) {
                  label = 'documented as refused, but accepted';
                } else if (old.jwt !== current.jwt) {
                  label = 'claims differ';
                }
              } else if (!old.ok && !current.ok) {
                totals.bothReject += 1;
                if (old.reason === current.reason) {
                  totals.sameReason += 1;
                } else {
                  totals.differentReason += 1;
                  label = `reason ${old.reason} -> ${current.reason}`;
                  // The reference may stop at a key problem or an invalid signature where the new
                  // verifier already refused the token as malformed or the key as unusable.
                  if (
                    (strictFamily ||
                      (old.reason === 'invalid signature' && families.includes('signature'))) &&
                    earlierRefusal.has(current.reason)
                  ) {
                    totals.documentedReasonDifference += 1;
                    documented = true;
                  }
                }
              } else if (old.ok) {
                totals.onlyOldAccepts += 1;
                label = 'only the reference accepts';
                documented = strictFamily;
              } else {
                totals.onlyNewAccepts += 1;
                label = 'ONLY THE NEW VERIFIER ACCEPTS';
              }

              if (label !== null && !documented) {
                unexplained.push(
                  `${entry.family} | ${entry.name}: ` +
                    `${encodeJson(old).slice(0, UNEXPLAINED_PREVIEW_CHARS)} vs ` +
                    encodeJson(current).slice(0, UNEXPLAINED_PREVIEW_CHARS),
                );
              }
            }),
          { concurrency: 1 },
        ).pipe(Effect.provide(verifiersLayer));

        expect(totals.cases).toBeGreaterThan(3000);
        expect(totals.bothAccept).toBeGreaterThan(300);
        expect(totals.onlyNewAccepts).toBe(0);
        expect(unexplained).toEqual([]);
      }),
    { timeout: 300_000 },
  );
});
