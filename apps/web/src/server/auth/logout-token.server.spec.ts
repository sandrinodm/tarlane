import { makeTestRuntimeWithLayer, runRaw } from '@/test/runtime.ts';
import { PublicDns, PublicFetch } from '@tarlane/net/effect';
import { Effect, Layer, Schema } from 'effect';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import type { RawJwk } from './jwks.server.ts';
import type { KeyResolver, LogoutTokenKind } from './logout-token.server.ts';

import { IssuerHttp } from './issuer-http.server.ts';
import {
  assertLogoutTokenHeader as assertLogoutTokenHeaderEffect,
  BACKCHANNEL_LOGOUT_EVENT,
  GLOBAL_TOKEN_REVOCATION_TYPE,
  Jwks,
  LogoutTokenError,
  makeKeyResolver,
  verifyAuth0LogoutToken as verifyAuth0LogoutTokenEffect,
  verifyOktaRevocationToken as verifyOktaRevocationTokenEffect,
} from './logout-token.server.ts';

/**
 * JSON-valued test payload dictionary allowing omitted keys via `undefined`.
 */
type JsonBag = Record<string, Schema.Json | undefined>;

const noop = () => undefined;

/**
 * Creates a deferred promise and its resolve callback.
 */
function createDeferred() {
  let resolve: () => void = noop;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

/**
 * Extracts a string URL from any `fetch` input.
 */
function requestInputUrl(input: URL | RequestInfo): string {
  if (typeof input === 'string') {
    return input;
  }

  return 'url' in input ? input.url : input.href;
}

const isLogoutTokenError = Schema.is(LogoutTokenError);

const auth0Issuer = 'https://tenant.auth0.com/';
const oktaIssuer = 'https://example.okta.com';
const clientId = 'client-id';
const endpointUrl = 'https://dashboard.example/api/auth/okta/global-token-revocation';
const now = new Date('2026-10-26T12:00:00Z');
const nowSeconds = Math.floor(now.getTime() / 1000);

let signingKey: CryptoKeyPair;
let otherKey: CryptoKeyPair;
let publicJwk: RawJwk;
let getKey: KeyResolver;

/**
 * Settles an effect the way a Promise-based call settles: resolves with its value or rejects with
 * its first failure.
 */
function settle<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  return runRaw(effect, Layer.empty);
}

/**
 * Verifies an Auth0 back-channel logout token.
 */
function verifyAuth0LogoutToken(...args: Parameters<typeof verifyAuth0LogoutTokenEffect>) {
  return settle(verifyAuth0LogoutTokenEffect(...args));
}

/**
 * Verifies an Okta revocation token.
 */
function verifyOktaRevocationToken(...args: Parameters<typeof verifyOktaRevocationTokenEffect>) {
  return settle(verifyOktaRevocationTokenEffect(...args));
}

/**
 * Checks a token header without any network access, returning the rejection reason or `'accepted'`.
 */
async function headerReason(kind: LogoutTokenKind, token: string): Promise<string> {
  try {
    await runRaw(assertLogoutTokenHeaderEffect(token, kind), Layer.empty);
  } catch (error) {
    if (isLogoutTokenError(error)) {
      return error.reason;
    }

    throw error;
  }

  return 'accepted';
}

/**
 * Builds a fresh key cache over the configured Auth0 issuer transport.
 */
function freshJwksRuntime() {
  return makeTestRuntimeWithLayer(
    Jwks.layer.pipe(
      Layer.provide(IssuerHttp.layer([auth0Issuer])),
      Layer.provide(
        Layer.succeed(
          PublicDns,
          PublicDns.of({
            resolve: () =>
              Effect.sync(() => {
                throw new Error('DNS must not be invoked');
              }),
          }),
        ),
      ),
    ),
  );
}

/**
 * Verifies a fresh Auth0 token signed with the given key id against the resolver.
 */
function verifyWith(remote: KeyResolver, kid = 'key-1') {
  return sign(auth0Claims(), { kid }).then((token) =>
    verifyAuth0LogoutToken({ token, issuer: auth0Issuer, clientId, keys: remote, now }),
  );
}

/**
 * A key set publishing the test key under `kid`, padded to exactly `size` bytes of UTF-8, as a
 * stream whose first chunk ends `splitAt` bytes in (then 64 KiB chunks).
 */
function paddedKeySet(kid: string, size: number, splitAt?: (bytes: Uint8Array) => number) {
  const encoder = new TextEncoder();
  const unpadded = encoder.encode(
    JSON.stringify({ keys: [{ ...publicJwk, kid }], pad: '' }),
  ).byteLength;
  const bytes = encoder.encode(
    JSON.stringify({ keys: [{ ...publicJwk, kid }], pad: 'x'.repeat(size - unpadded) }),
  );
  if (bytes.byteLength !== size) {
    throw new Error(`expected padded key set of ${size} bytes, got ${bytes.byteLength}`);
  }

  const chunks: Array<Uint8Array> = [];
  let offset = splitAt === undefined ? 0 : splitAt(bytes);
  if (offset > 0) {
    chunks.push(bytes.slice(0, offset));
  }

  for (; offset < bytes.byteLength; offset += 64 * 1024) {
    chunks.push(bytes.slice(offset, offset + 64 * 1024));
  }

  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks.shift();
      if (next === undefined) {
        controller.close();
      } else {
        controller.enqueue(next);
      }
    },
  });
}

/**
 * Generates an RSA signing key pair with WebCrypto.
 */
function generateKeyPair(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );
}

/**
 * Base64url-encodes JSON.
 */
function b64u(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

/**
 * Signs a compact JWT with the given header and claims.
 */
async function sign(
  claims: JsonBag,
  header: JsonBag = {},
  key: CryptoKey = signingKey.privateKey,
): Promise<string> {
  const input = `${b64u({ alg: 'RS256', typ: 'JWT', kid: 'key-1', ...header })}.${b64u(claims)}`;
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(input),
  );
  return `${input}.${Buffer.from(signature).toString('base64url')}`;
}

/**
 * Builds valid Auth0 logout token claims.
 */
function auth0Claims(overrides: JsonBag = {}) {
  return {
    iss: auth0Issuer,
    aud: clientId,
    iat: nowSeconds,
    exp: nowSeconds + 120,
    jti: 'jti-1',
    sub: 'auth0|1',
    sid: 'sid-1',
    events: { [BACKCHANNEL_LOGOUT_EVENT]: {} },
    ...overrides,
  };
}

/**
 * Builds valid Okta revocation token claims.
 */
function oktaClaims(overrides: JsonBag = {}) {
  return {
    iss: oktaIssuer,
    aud: endpointUrl,
    sub: clientId,
    iat: nowSeconds,
    nbf: nowSeconds - 300,
    exp: nowSeconds + 300,
    jti: 'jti-1',
    ...overrides,
  };
}

/**
 * Verifies an Auth0 logout token with the test key set.
 */
function verifyAuth0(token: string) {
  return verifyAuth0LogoutToken({ token, issuer: auth0Issuer, clientId, keys: getKey, now });
}

/**
 * Verifies an Okta revocation token with the test key set.
 */
function verifyOkta(token: string) {
  return verifyOktaRevocationToken({
    token,
    issuer: oktaIssuer,
    endpointUrl,
    clientId,
    keys: getKey,
    now,
  });
}

/**
 * Returns the reason of the verification error a promise rejects with.
 */
async function reasonOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (isLogoutTokenError(error)) {
      return error.reason;
    }

    throw new Error(`expected LogoutTokenError, got ${String(error)}`, { cause: error });
  }

  throw new Error('expected the promise to reject');
}

beforeAll(async () => {
  signingKey = await generateKeyPair();
  otherKey = await generateKeyPair();
  publicJwk = {
    ...(await crypto.subtle.exportKey('jwk', signingKey.publicKey)),
    kid: 'key-1',
    alg: 'RS256',
    use: 'sig',
  };
  getKey = await runRaw(makeKeyResolver([publicJwk]), Layer.empty);
});

describe('Auth0 back-channel logout token', () => {
  it('accepts a valid token with sid and sub', async () => {
    await expect(verifyAuth0(await sign(auth0Claims()))).resolves.toEqual({
      jti: 'jti-1',
      iat: nowSeconds,
      exp: nowSeconds + 120,
      sub: 'auth0|1',
      sid: 'sid-1',
    });
  });

  it('accepts the logout+jwt type, an audience array, and a sub-only or sid-only token', async () => {
    await expect(
      verifyAuth0(await sign(auth0Claims(), { typ: 'logout+jwt' })),
    ).resolves.toBeDefined();
    await expect(
      verifyAuth0(await sign(auth0Claims({ aud: ['other', clientId] }))),
    ).resolves.toBeDefined();
    await expect(verifyAuth0(await sign(auth0Claims({ sid: undefined })))).resolves.toMatchObject({
      sid: null,
      sub: 'auth0|1',
    });
    await expect(verifyAuth0(await sign(auth0Claims({ sub: undefined })))).resolves.toMatchObject({
      sid: 'sid-1',
      sub: null,
    });
  });

  it('accepts a token without a typ header', async () => {
    await expect(verifyAuth0(await sign(auth0Claims(), { typ: undefined }))).resolves.toMatchObject(
      { sid: 'sid-1' },
    );
  });

  it.each([
    ['issuer', { iss: 'https://evil.auth0.com/' }],
    ['issuer without the trailing slash', { iss: 'https://tenant.auth0.com' }],
    ['audience', { aud: 'other-client' }],
    ['expiry', { exp: nowSeconds - 300 }],
    ['future iat', { iat: nowSeconds + 600, exp: nowSeconds + 900 }],
    ['future nbf', { nbf: nowSeconds + 600 }],
    ['old iat', { iat: nowSeconds - 3600, exp: nowSeconds + 100 }],
    ['missing jti', { jti: undefined }],
    ['missing exp', { exp: undefined }],
    ['missing iat', { iat: undefined }],
  ])('rejects a wrong %s', async (_name, overrides) => {
    expect(await reasonOf(verifyAuth0(await sign(auth0Claims(overrides))))).toBe(
      'verification_failed',
    );
  });

  it('rejects a wrong type, missing events, a nonce, and a token with neither sub nor sid', async () => {
    expect(await reasonOf(verifyAuth0(await sign(auth0Claims(), { typ: 'at+jwt' })))).toBe(
      'invalid_typ',
    );
    expect(await reasonOf(verifyAuth0(await sign(auth0Claims(), { typ: 7 })))).toBe('invalid_typ');
    expect(await reasonOf(verifyAuth0(await sign(auth0Claims({ events: undefined }))))).toBe(
      'missing_logout_event',
    );
    expect(await reasonOf(verifyAuth0(await sign(auth0Claims({ events: { other: {} } }))))).toBe(
      'missing_logout_event',
    );
    expect(await reasonOf(verifyAuth0(await sign(auth0Claims({ nonce: 'n' }))))).toBe(
      'nonce_present',
    );
    expect(
      await reasonOf(verifyAuth0(await sign(auth0Claims({ sub: undefined, sid: undefined })))),
    ).toBe('missing_sub_and_sid');
  });

  it('rejects tokens signed with another key, tampered payloads, alg none and HS256', async () => {
    expect(await reasonOf(verifyAuth0(await sign(auth0Claims(), {}, otherKey.privateKey)))).toBe(
      'verification_failed',
    );

    const [header, , signature] = (await sign(auth0Claims())).split('.');
    const tampered = `${header}.${b64u(auth0Claims({ sid: 'other-sid' }))}.${signature}`;
    expect(await reasonOf(verifyAuth0(tampered))).toBe('verification_failed');

    const none = `${b64u({ alg: 'none', typ: 'JWT' })}.${b64u(auth0Claims())}.`;
    expect(await reasonOf(verifyAuth0(none))).toBe('invalid_alg');
    const hs256 = `${b64u({ alg: 'HS256', typ: 'JWT' })}.${b64u(auth0Claims())}.${Buffer.from('x').toString('base64url')}`;
    expect(await reasonOf(verifyAuth0(hs256))).toBe('invalid_alg');
    expect(await reasonOf(verifyAuth0(await sign(auth0Claims(), { alg: 'RS512' })))).toBe(
      'invalid_alg',
    );
    expect(await reasonOf(verifyAuth0('not-a-jwt'))).toBe('verification_failed');
  });

  it('keeps claim values out of the sanitized cause', async () => {
    const error = await verifyAuth0(
      await sign(auth0Claims({ iss: 'https://secret-issuer.example/' })),
    ).then(
      () => {
        throw new Error('expected the token to be rejected');
      },
      (error_: unknown) => error_,
    );
    expect(isLogoutTokenError(error)).toBe(true);
    const detail = isLogoutTokenError(error) ? error.detail : null;
    expect(JSON.stringify(detail)).not.toContain('secret-issuer');
    expect(detail?.name).toBe('ClaimValidationFailed');
  });

  it('tolerates 60 seconds of clock skew', async () => {
    await expect(
      verifyAuth0(await sign(auth0Claims({ iat: nowSeconds + 45, exp: nowSeconds + 165 }))),
    ).resolves.toBeDefined();
    await expect(
      verifyAuth0(await sign(auth0Claims({ iat: nowSeconds - 100, exp: nowSeconds - 45 }))),
    ).resolves.toBeDefined();
  });
});

describe('Okta global token revocation token', () => {
  const header = { typ: GLOBAL_TOKEN_REVOCATION_TYPE };

  it('requires the type header', async () => {
    expect(await reasonOf(verifyOkta(await sign(oktaClaims(), { typ: undefined })))).toBe(
      'invalid_typ',
    );
  });

  it('accepts a valid token', async () => {
    await expect(verifyOkta(await sign(oktaClaims(), header))).resolves.toEqual({
      jti: 'jti-1',
      iat: nowSeconds,
      exp: nowSeconds + 300,
      sub: clientId,
      sid: null,
    });
  });

  it.each([
    ['issuer', { iss: 'https://evil.okta.com' }],
    ['audience', { aud: 'https://dashboard.example/api/auth/okta/global-token-revocation/' }],
    ['expiry', { exp: nowSeconds - 120 }],
    ['future nbf', { nbf: nowSeconds + 600 }],
    ['future iat', { iat: nowSeconds + 600, nbf: nowSeconds, exp: nowSeconds + 900 }],
    ['missing jti', { jti: undefined }],
    ['missing sub', { sub: undefined }],
  ])('rejects a wrong %s', async (_name, overrides) => {
    expect(await reasonOf(verifyOkta(await sign(oktaClaims(overrides), header)))).toBe(
      'verification_failed',
    );
  });

  it('rejects a subject other than the client id and a wrong type', async () => {
    expect(
      await reasonOf(verifyOkta(await sign(oktaClaims({ sub: 'other-client' }), header))),
    ).toBe('invalid_subject');
    expect(await reasonOf(verifyOkta(await sign(oktaClaims())))).toBe('invalid_typ');
  });

  it('rejects alg none, HS256 and a foreign signing key', async () => {
    const none = `${b64u({ alg: 'none', ...header })}.${b64u(oktaClaims())}.`;
    expect(await reasonOf(verifyOkta(none))).toBe('invalid_alg');
    const hs256 = `${b64u({ alg: 'HS256', ...header })}.${b64u(oktaClaims())}.${Buffer.from('x').toString('base64url')}`;
    expect(await reasonOf(verifyOkta(hs256))).toBe('invalid_alg');
    expect(await reasonOf(verifyOkta(await sign(oktaClaims(), header, otherKey.privateKey)))).toBe(
      'verification_failed',
    );
  });
});

describe('token header checks', () => {
  it('runs without a key set and rejects bad headers', async () => {
    expect(await headerReason('auth0', 'garbage')).toBe('verification_failed');
    expect(await headerReason('auth0', await sign(auth0Claims(), { alg: 'RS512' }))).toBe(
      'invalid_alg',
    );
    expect(await headerReason('auth0', await sign(auth0Claims(), { typ: 'at+jwt' }))).toBe(
      'invalid_typ',
    );
    expect(await headerReason('auth0', await sign(auth0Claims(), { typ: undefined }))).toBe(
      'accepted',
    );
    expect(await headerReason('auth0', await sign(auth0Claims(), { typ: 'logout+jwt' }))).toBe(
      'accepted',
    );
    expect(await headerReason('okta', await sign(oktaClaims(), { typ: 'JWT' }))).toBe(
      'invalid_typ',
    );
    expect(
      await headerReason('okta', await sign(oktaClaims(), { typ: GLOBAL_TOKEN_REVOCATION_TYPE })),
    ).toBe('accepted');
  });
});

describe('remote key set', () => {
  const jwksUri = 'https://tenant.auth0.com/.well-known/jwks.json';
  let runtime = freshJwksRuntime();

  /**
   * Returns a key resolver for a JWKS URI whose requests go through the given transport.
   */
  function getJwksResolver(uri: string, fetchOverride: typeof fetch): KeyResolver {
    const resolver = runtime.runPromise(
      Jwks.use((jwks) => jwks.resolver(uri)).pipe(
        Effect.provideService(PublicFetch, fetchOverride),
      ),
    );

    return {
      resolve: (selection) =>
        Effect.flatMap(
          Effect.promise(() => resolver),
          (keys) => keys.resolve(selection),
        ),
    };
  }

  /**
   * Forgets cached key sets by building a fresh cache.
   */
  function resetJwksResolvers(): void {
    void runtime.dispose();
    runtime = freshJwksRuntime();
  }

  let rotatedJwk: RawJwk;
  let published: Array<RawJwk>;
  let requests: Array<{ url: string; init: RequestInit | undefined }>;
  let fetchStub: typeof fetch;

  beforeAll(async () => {
    rotatedJwk = {
      ...(await crypto.subtle.exportKey('jwk', signingKey.publicKey)),
      kid: 'key-2',
      alg: 'RS256',
    };
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    resetJwksResolvers();
    published = [publicJwk];
    requests = [];
    fetchStub = (input: URL | RequestInfo, init?: RequestInit) => {
      requests.push({ url: requestInputUrl(input), init });

      return Promise.resolve(
        new Response(JSON.stringify({ keys: published }), {
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('fetches the JWKS with a timeout and without redirects, and verifies against it', async () => {
    const remote = getJwksResolver(jwksUri, fetchStub);
    await expect(verifyWith(remote)).resolves.toMatchObject({ sid: 'sid-1' });

    expect(requests.map((request) => request.url)).toEqual([jwksUri]);
    expect(requests[0]?.init?.redirect).toBe('manual');
    expect(requests[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('reuses the resolved key set until the cache expires', async () => {
    const remote = getJwksResolver(jwksUri, fetchStub);
    await verifyWith(remote);
    await verifyWith(remote);
    expect(requests).toHaveLength(1);

    vi.setSystemTime(new Date(now.getTime() + 10 * 60 * 1000 + 1));
    await verifyWith(remote);
    expect(requests).toHaveLength(2);
  });

  it('does not share a pending fetch between concurrent requests', async () => {
    const { promise: gate, resolve: release } = createDeferred();
    const remote = getJwksResolver(
      jwksUri,
      async (input: URL | RequestInfo, init?: RequestInit) => {
        await gate;

        return fetchStub(input, init);
      },
    );
    const selection = {
      algorithm: 'RS256',
      kid: 'key-1',
      protectedHeader: { alg: 'RS256', kid: 'key-1' },
    } as const;
    const pending = Promise.all([
      runRaw(remote.resolve(selection), Layer.empty),
      runRaw(remote.resolve(selection), Layer.empty),
    ]);
    release();
    await pending;

    expect(requests).toHaveLength(2);
  });

  it('refetches at most once per 30 seconds for an unknown key id', async () => {
    const remote = getJwksResolver(jwksUri, fetchStub);
    await verifyWith(remote);

    // Within the window: no refetch, even for repeated unknown key ids.
    vi.setSystemTime(new Date(now.getTime() + 5000));
    expect(await reasonOf(verifyWith(remote, 'unknown'))).toBe('verification_failed');
    expect(await reasonOf(verifyWith(remote, 'unknown'))).toBe('verification_failed');
    expect(requests).toHaveLength(1);

    // After the window: one refetch, then the window restarts.
    vi.setSystemTime(new Date(now.getTime() + 31_000));
    expect(await reasonOf(verifyWith(remote, 'unknown'))).toBe('verification_failed');
    expect(await reasonOf(verifyWith(remote, 'unknown'))).toBe('verification_failed');
    expect(requests).toHaveLength(2);
  });

  it('picks up a rotated key after the refetch window', async () => {
    const remote = getJwksResolver(jwksUri, fetchStub);
    await verifyWith(remote);
    published = [publicJwk, rotatedJwk];

    vi.setSystemTime(new Date(now.getTime() + 5000));
    expect(await reasonOf(verifyWith(remote, 'key-2'))).toBe('verification_failed');

    vi.setSystemTime(new Date(now.getTime() + 31_000));
    await expect(verifyWith(remote, 'key-2')).resolves.toBeDefined();
    expect(requests).toHaveLength(2);
  });

  it('holds off refreshes after a failed refresh and keeps serving the cached keys', async () => {
    const remote = getJwksResolver(jwksUri, fetchStub);
    await verifyWith(remote);
    let failing = true;
    const base = fetchStub;
    fetchStub = (input: URL | RequestInfo, init?: RequestInit) =>
      failing
        ? (requests.push({ url: requestInputUrl(input), init }),
          Promise.resolve(new Response('down', { status: 503 })))
        : base(input, init);
    const failingRemote = getJwksResolver(jwksUri, fetchStub);
    await verifyWith(failingRemote);

    // The cached set is older than the interval: the first unknown key id tries a refresh, which
    // fails.
    vi.setSystemTime(new Date(now.getTime() + 31_000));
    await expect(verifyWith(failingRemote, 'unknown')).rejects.toMatchObject({
      _tag: 'JwksUnavailableError',
    });
    const afterFirst = requests.length;

    // Immediate retries do not fetch again, and the cached keys still verify a known key id.
    const retryReasons = await Array.from({ length: 5 }).reduce<Promise<Array<string>>>(
      async (previousPromise) => {
        const previous = await previousPromise;
        const reason = await reasonOf(verifyWith(failingRemote, 'unknown'));
        return [...previous, reason];
      },
      Promise.resolve([]),
    );
    expect(retryReasons).toEqual(Array.from({ length: 5 }, () => 'verification_failed'));

    await expect(verifyWith(failingRemote)).resolves.toMatchObject({ sid: 'sid-1' });
    expect(requests).toHaveLength(afterFirst);

    // After the interval one more attempt is allowed.
    vi.setSystemTime(new Date(now.getTime() + 62_000));
    failing = false;
    await reasonOf(verifyWith(failingRemote, 'unknown'));
    expect(requests).toHaveLength(afterFirst + 1);
  });

  it('reserves the refresh before the request, so concurrent unknown key ids fetch once', async () => {
    const remote = getJwksResolver(jwksUri, fetchStub);
    await verifyWith(remote);
    vi.setSystemTime(new Date(now.getTime() + 31_000));
    const { promise: gate, resolve: release } = createDeferred();
    const slow = getJwksResolver(jwksUri, async (input: URL | RequestInfo, init?: RequestInit) => {
      await gate;

      return fetchStub(input, init);
    });
    const selection = {
      algorithm: 'RS256',
      kid: 'unknown',
      protectedHeader: { alg: 'RS256', kid: 'unknown' },
    } as const;

    const pending = Promise.allSettled(
      Array.from({ length: 5 }, () => runRaw(slow.resolve(selection), Layer.empty)),
    );
    release();
    await pending;

    expect(requests).toHaveLength(2);
  });

  it('holds off a first load for the interval after it failed, and does not cache the failure', async () => {
    let status = 503;
    const flaky: typeof fetch = (input: URL | RequestInfo, init?: RequestInit) =>
      status === 200
        ? fetchStub(input, init)
        : (requests.push({ url: requestInputUrl(input), init }),
          Promise.resolve(new Response('down', { status })));
    const remote = getJwksResolver(jwksUri, flaky);
    await expect(verifyWith(remote)).rejects.toMatchObject({ _tag: 'JwksUnavailableError' });
    await expect(verifyWith(remote)).rejects.toMatchObject({ _tag: 'JwksUnavailableError' });
    expect(requests).toHaveLength(1);

    status = 200;
    vi.setSystemTime(new Date(now.getTime() + 31_000));
    await expect(verifyWith(remote)).resolves.toMatchObject({ sid: 'sid-1' });
    expect(requests).toHaveLength(2);
  });

  // A refetch happens only when no key matches the key id, not when the matching key cannot be
  // imported.
  it('does not refetch when the only key with the key id cannot be used', async () => {
    published = [publicJwk, { ...rotatedJwk, key_ops: ['verify', 'sign'] }];
    const remote = getJwksResolver(jwksUri, fetchStub);
    await verifyWith(remote);

    vi.setSystemTime(new Date(now.getTime() + 31_000));
    expect(await reasonOf(verifyWith(remote, 'key-2'))).toBe('verification_failed');
    expect(requests).toHaveLength(1);
  });

  it('rejects a token whose key id is not published', async () => {
    const remote = getJwksResolver(jwksUri, fetchStub);
    expect(await reasonOf(verifyWith(remote, 'unknown'))).toBe('verification_failed');
  });

  it.each([
    ['a network error', () => Promise.reject(new TypeError('fetch failed'))],
    ['a timeout', () => Promise.reject(new DOMException('timed out', 'TimeoutError'))],
    ['a server error', () => Promise.resolve(new Response('boom', { status: 503 }))],
    ['a redirect', () => Promise.reject(new TypeError('redirect mode is set to error'))],
    ['an invalid document', () => Promise.resolve(new Response(JSON.stringify({ nokeys: true })))],
    ['a non-JSON document', () => Promise.resolve(new Response('<html>'))],
    [
      'a key set with a member that is not an object',
      () => Promise.resolve(new Response('{"keys":["x"]}')),
    ],
    ['a key set whose keys are not an array', () => Promise.resolve(new Response('{"keys":{}}'))],
  ])('raises a key set error for %s instead of a token error', async (_name, respond) => {
    const remote = getJwksResolver(jwksUri, () => respond());
    await expect(verifyWith(remote)).rejects.toMatchObject({ _tag: 'JwksUnavailableError' });
    // A failure is not cached.
    expect(await fetchOk(remote)).toBe(false);
  });

  it('refuses a JWKS URI that is not https without fetching', async () => {
    const remote = getJwksResolver('http://tenant.auth0.com/jwks', fetchStub);
    await expect(verifyWith(remote)).rejects.toMatchObject({ _tag: 'JwksUnavailableError' });
    expect(requests).toEqual([]);
  });

  it('never follows a redirect: the 3xx answer is a key set error and the target is not requested', async () => {
    const seen: Array<string> = [];
    const remote = getJwksResolver(jwksUri, (input: URL | RequestInfo) => {
      seen.push(requestInputUrl(input));

      return Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { Location: 'https://evil.example/keys.json' },
        }),
      );
    });
    const error = await verifyWith(remote).catch((error_: unknown) => error_);
    expect(error).toMatchObject({
      _tag: 'JwksUnavailableError',
      detail: { message: 'jwks_http_302' },
    });
    expect(seen).toEqual([jwksUri]);
  });

  it('refuses a key set larger than 256 KiB', async () => {
    const remote = getJwksResolver(jwksUri, () =>
      Promise.resolve(new Response(JSON.stringify({ keys: [], padding: 'x'.repeat(256 * 1024) }))),
    );
    await expect(verifyWith(remote)).rejects.toMatchObject({
      _tag: 'JwksUnavailableError',
      detail: { message: 'jwks_too_large' },
    });
  });

  it('cancels a streamed key set as soon as it crosses the limit', async () => {
    let pulled = 0;
    let cancelled = false;
    const chunk = new TextEncoder().encode('x'.repeat(64 * 1024));
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const remote = getJwksResolver(jwksUri, () => Promise.resolve(new Response(body)));
    await expect(verifyWith(remote)).rejects.toMatchObject({
      _tag: 'JwksUnavailableError',
      detail: { message: 'jwks_too_large' },
    });

    expect(cancelled).toBe(true);
    // Never pulls far past the 256 KiB limit (4 chunks), whatever the stream could still produce.
    expect(pulled).toBeLessThanOrEqual(8);
  });

  it('refuses a declared Content-Length over the limit without reading the body', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const remote = getJwksResolver(jwksUri, () =>
      Promise.resolve(
        new Response(body, { headers: { 'Content-Length': String(256 * 1024 + 1) } }),
      ),
    );
    await expect(verifyWith(remote)).rejects.toMatchObject({
      _tag: 'JwksUnavailableError',
      detail: { message: 'jwks_too_large' },
    });
    expect(cancelled).toBe(true);
  });

  it('decodes a multibyte character split across two chunks', async () => {
    const kid = 'key-€';
    const remote = getJwksResolver(jwksUri, () =>
      Promise.resolve(
        new Response(
          // The first chunk ends after the first of the three bytes of "€".
          paddedKeySet(kid, 4096, (bytes) => {
            const euro = new TextEncoder().encode('€');
            const index = bytes.findIndex(
              (byte, at) => byte === euro[0] && bytes[at + 1] === euro[1],
            );
            return index + 1;
          }),
        ),
      ),
    );
    await expect(verifyWith(remote, kid)).resolves.toMatchObject({ sid: 'sid-1' });
  });

  it('accepts a key set of exactly 256 KiB, streamed or with its Content-Length declared', async () => {
    const streamed = getJwksResolver(jwksUri, () =>
      Promise.resolve(new Response(paddedKeySet('key-1', 256 * 1024))),
    );
    await expect(verifyWith(streamed)).resolves.toMatchObject({ sid: 'sid-1' });

    resetJwksResolvers();
    const declared = getJwksResolver(jwksUri, () =>
      Promise.resolve(
        new Response(paddedKeySet('key-1', 256 * 1024), {
          headers: { 'Content-Length': String(256 * 1024) },
        }),
      ),
    );
    await expect(verifyWith(declared)).resolves.toMatchObject({ sid: 'sid-1' });
  });

  it('refuses a streamed key set of 256 KiB and one byte', async () => {
    const remote = getJwksResolver(jwksUri, () =>
      Promise.resolve(new Response(paddedKeySet('key-1', 256 * 1024 + 1))),
    );
    await expect(verifyWith(remote)).rejects.toMatchObject({
      _tag: 'JwksUnavailableError',
      detail: { message: 'jwks_too_large' },
    });
  });

  it('refuses a key set host that does not resolve to public addresses, without fetching', async () => {
    const remote = getJwksResolver('https://unlisted.auth0.com/jwks.json', fetchStub);
    await expect(verifyWith(remote)).rejects.toMatchObject({ _tag: 'JwksUnavailableError' });
    expect(requests).toEqual([]);
  });

  it('keeps at most 64 key sets, dropping the oldest first', async () => {
    void runtime.dispose();
    runtime = freshJwksRuntime();
    const uris = Array.from(
      { length: 65 },
      (_unused, index) => `https://tenant.auth0.com/jwks-${index}.json`,
    );
    await uris.reduce(async (previous, uri) => {
      await previous;
      await verifyWith(getJwksResolver(uri, fetchStub));
    }, Promise.resolve());

    expect(requests).toHaveLength(65);

    // The newest key set is still cached; the oldest was evicted and is fetched again.
    await verifyWith(getJwksResolver(uris[64] ?? '', fetchStub));
    expect(requests).toHaveLength(65);
    await verifyWith(getJwksResolver(uris[0] ?? '', fetchStub));
    expect(requests).toHaveLength(66);
  });
});

/**
 * Returns whether verification succeeds with the resolver.
 */
function fetchOk(remote: KeyResolver): Promise<boolean> {
  return verifyWith(remote).then(
    () => true,
    () => false,
  );
}
