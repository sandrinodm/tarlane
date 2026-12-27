import type { Schema } from 'effect';

import { describe, expect, it } from '@effect/vitest';
import { DnsLookupError, PublicDns } from '@tarlane/net/effect';
import { getWorkloadProviderAdapter } from '@tarlane/trusted-publishing';
import { Clock, Effect, Layer } from 'effect';
import { afterEach, vi } from 'vitest';

import type { JsonRecord } from '../runtime/json.ts';

import { isJsonRecord } from '../runtime/json.ts';
import { oidcKeysRuntime } from '../test/oidc.ts';
import { UpstreamHttp } from '../upstreams/http.ts';
import { OidcKeys, verifyOidcJwt } from './jwt.ts';
import { TrustedIssuerHttp } from './trusted-issuer.ts';

type ClaimMap = { readonly [key: string]: Schema.Json | undefined };
type JwtAlgorithm = 'ES256' | 'RS256';

type JwksFixture = {
  issuer: string;
  kid: string;
  alg: JwtAlgorithm;
  privateKey: CryptoKey;
  publicJwk: JsonRecord;
};

type MockFetchOptions = {
  jwksUri?: string;
  discoveryStatus?: number;
  discoveryBody?: Schema.Json;
  discoveryThrows?: boolean;
  jwksStatus?: number;
  jwksBody?: Schema.Json;
  publicJwk?: JsonRecord;
};

/**
 * Runs verification and reports the outcome as data for concise assertions.
 */
function verifyOutcome(...args: Parameters<typeof verifyOidcJwt>) {
  return oidcKeysRuntime.runPromise(
    verifyOidcJwt(...args).pipe(
      Effect.map((jwt) => ({ ok: true as const, jwt })),
      Effect.catchTag('OidcJwtError', (error) =>
        Effect.succeed({ ok: false as const, reason: error.reason }),
      ),
    ),
  );
}

/**
 * Runs verification on the production key path (no injected `fetchJwks`) with every transport
 * observed: the trusted issuer client, the guarded client, DNS (DoH in production) and global
 * `fetch`.
 */
function verifyOnLivePath(
  token: string,
  trustedFetch: typeof fetch = async () => {
    throw new Error('trusted issuer client is unavailable in this spec');
  },
) {
  return Effect.gen(function* () {
    const trusted = vi.fn<typeof fetch>(trustedFetch);
    const resolve = vi.fn<
      (hostname: string) => Effect.Effect<ReadonlyArray<string>, DnsLookupError>
    >((hostname: string) =>
      Effect.fail(
        new DnsLookupError({ hostname, reason: 'transport', message: 'resolver unavailable' }),
      ),
    );
    const network = vi.fn<typeof fetch>(async () => new Response('must not connect'));
    vi.stubGlobal('fetch', network);
    const guardedUrls: Array<string> = [];
    const guarded = Layer.effect(
      UpstreamHttp,
      Effect.gen(function* () {
        const live = yield* UpstreamHttp;
        return UpstreamHttp.of({
          fetch: (url, init, timeoutMs) => {
            guardedUrls.push(url.href);
            return live.fetch(url, init, timeoutMs);
          },
          fetchText: (url, init, timeoutMs, maxBytes) => {
            guardedUrls.push(url.href);
            return live.fetchText(url, init, timeoutMs, maxBytes);
          },
        });
      }),
    ).pipe(
      Layer.provide(UpstreamHttp.layer),
      Layer.provide(Layer.succeed(PublicDns, PublicDns.of({ resolve }))),
    );
    const outcome = yield* verifyOidcJwt(token, {
      expectedAudience: audience,
      nowSeconds: now,
    }).pipe(
      Effect.map((jwt) => ({ ok: true as const, jwt })),
      Effect.catchTag('OidcJwtError', (error) =>
        Effect.succeed({ ok: false as const, reason: error.reason }),
      ),
      Effect.provide(
        OidcKeys.layerNoDeps.pipe(Layer.provide([guarded, TrustedIssuerHttp.layerTest(trusted)])),
      ),
    );
    return { outcome, trusted, resolve, network, guardedUrls };
  });
}

const audience = 'npm:registry.npmjs.org';
const githubIssuer = 'https://token.actions.githubusercontent.com';
const circleCiIssuer = 'https://oidc.circleci.com/org/123e4567-e89b-12d3-a456-426614174000';
const now = 1_900_000_000;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('OIDC JWT verification', () => {
  it('rejects malformed compact JWTs and non-object JSON payloads', async () => {
    const options = { expectedAudience: audience, fetchJwks: failFetch };
    await expect(verifyOutcome('not-a-jwt', options)).resolves.toEqual({
      ok: false,
      reason: 'malformed token',
    });
    await expect(verifyOutcome('..', options)).resolves.toEqual({
      ok: false,
      reason: 'malformed token',
    });
    await expect(
      verifyOutcome(`bad$.${base64UrlEncodeJson(githubClaims())}.sig`, options),
    ).resolves.toEqual({
      ok: false,
      reason: 'malformed token',
    });
    await expect(verifyOutcome(tokenWithJson([], githubClaims()), options)).resolves.toEqual({
      ok: false,
      reason: 'malformed token',
    });
    await expect(
      verifyOutcome(tokenWithJson({ alg: 'ES256', kid: 'kid' }, []), options),
    ).resolves.toEqual({
      ok: false,
      reason: 'malformed token',
    });
  });

  it('rejects oversized OIDC JWTs before fetching provider metadata', async () => {
    const oversizedToken = `${'a'.repeat(9000)}.${base64UrlEncodeJson(githubClaims())}.signature`;
    let fetchCalled = false;

    await expect(
      verifyOutcome(oversizedToken, {
        expectedAudience: audience,
        fetchJwks: () => {
          fetchCalled = true;
          throw new Error('oversized token must not fetch');
        },
      }),
    ).resolves.toEqual({ ok: false, reason: 'malformed token' });
    expect(fetchCalled).toBe(false);
  });

  it('rejects unsupported algorithms before fetching provider metadata', async () => {
    const headers: ReadonlyArray<ClaimMap> = [
      { kid: 'kid' },
      { alg: 42, kid: 'kid' },
      { alg: 'HS256', kid: 'kid' },
    ];
    await Promise.all(
      headers.map(async (header) => {
        await expect(
          verifyOutcome(tokenWithJson(header, githubClaims()), { expectedAudience: audience }),
        ).resolves.toEqual({
          ok: false,
          reason: 'unsupported algorithm',
        });
      }),
    );
  });

  it('rejects tokens without a usable signing key id before discovery', async () => {
    const headers: ReadonlyArray<ClaimMap> = [
      { alg: 'ES256' },
      { alg: 'ES256', kid: '' },
      { alg: 'ES256', kid: 42 },
    ];
    await Promise.all(
      headers.map(async (header) => {
        await expect(
          verifyOutcome(tokenWithJson(header, githubClaims()), { expectedAudience: audience }),
        ).resolves.toEqual({
          ok: false,
          reason: 'missing key id',
        });
      }),
    );
  });

  it('validates required issuer subject audience and expiry claims', async () => {
    const cases: Array<[string, ClaimMap]> = [
      ['invalid issuer', { iss: '' }],
      ['invalid issuer', { iss: 42 }],
      ['invalid subject', { sub: '' }],
      ['invalid subject', { sub: 42 }],
      ['invalid audience', { aud: 'npm:other' }],
      ['invalid audience', { aud: ['npm:other'] }],
      ['invalid audience', { aud: [audience, 42] }],
      ['invalid expiry', { exp: undefined }],
      ['invalid expiry', { exp: Number.NaN }],
    ];
    await Promise.all(
      cases.map(async ([reason, overrides]) => {
        await expect(
          verifyOutcome(tokenWithJson({ alg: 'ES256', kid: 'kid' }, githubClaims(overrides)), {
            expectedAudience: audience,
            fetchJwks: failFetch,
          }),
        ).resolves.toEqual({ ok: false, reason });
      }),
    );
  });

  it('rejects unsupported issuers before fetching discovery metadata', async () => {
    let fetchCalled = false;

    await expect(
      verifyOutcome(
        tokenWithJson(
          { alg: 'ES256', kid: 'kid' },
          githubClaims({ iss: 'https://issuer.example.test', jti: undefined }),
        ),
        {
          expectedAudience: audience,
          fetchJwks: () => {
            fetchCalled = true;
            throw new Error('unsupported issuer must not fetch discovery metadata');
          },
        },
      ),
    ).resolves.toEqual({ ok: false, reason: 'unsupported issuer' });
    expect(fetchCalled).toBe(false);
  });

  it.live.each([
    'https://issuer.example.test',
    'https://token.actions.githubusercontent.com.evil.test',
  ])('refuses a foreign issuer %s on the production path without any transport', (iss) =>
    Effect.gen(function* () {
      const live = yield* verifyOnLivePath(
        tokenWithJson({ alg: 'ES256', kid: 'kid' }, githubClaims({ iss })),
      );
      expect(live.outcome).toEqual({ ok: false, reason: 'unsupported issuer' });
      expect(live.trusted).not.toHaveBeenCalled();
      expect(live.guardedUrls).toEqual([]);
      expect(live.resolve).not.toHaveBeenCalled();
      expect(live.network).not.toHaveBeenCalled();
    }),
  );

  it.live('observes the trusted issuer client on the production path for a supported issuer', () =>
    Effect.gen(function* () {
      const live = yield* verifyOnLivePath(
        tokenWithJson({ alg: 'ES256', kid: 'kid' }, githubClaims()),
      );
      expect(live.outcome).toEqual({ ok: false, reason: 'signing key unavailable' });
      expect(live.trusted).toHaveBeenCalledTimes(1);
      expect(live.guardedUrls).toEqual([]);
      expect(live.resolve).not.toHaveBeenCalled();
      expect(live.network).not.toHaveBeenCalled();
    }),
  );

  it('fails closed when a detected provider cannot build a discovery URL', async () => {
    const issuer = 'https://issuer-without-discovery.example.test';
    await withProviderWithoutDiscovery(issuer, async () => {
      await expect(
        verifyOutcome(tokenWithJson({ alg: 'ES256', kid: 'kid' }, githubClaims({ iss: issuer })), {
          expectedAudience: audience,
          nowSeconds: now,
          fetchJwks: failFetch,
        }),
      ).resolves.toEqual({ ok: false, reason: 'signing key unavailable' });
    });
  });

  it('enforces expiry issued-at and not-before windows with clock skew', async () => {
    const cases: Array<[string, ClaimMap, number | undefined]> = [
      ['expired token', { exp: now - 60 }, undefined],
      ['invalid issued at', { iat: 'yesterday' }, undefined],
      ['future issued at', { iat: now + 61 }, undefined],
      ['future issued at', { iat: now + 11 }, 10],
      ['invalid not before', { nbf: 'tomorrow' }, undefined],
      ['token not active', { nbf: now + 61 }, undefined],
      ['token not active', { nbf: now + 11 }, 10],
    ];
    await Promise.all(
      cases.map(async ([reason, overrides, clockSkewSeconds]) => {
        const verifyOptions =
          clockSkewSeconds === undefined
            ? { expectedAudience: audience, nowSeconds: now, fetchJwks: failFetch }
            : {
                expectedAudience: audience,
                nowSeconds: now,
                fetchJwks: failFetch,
                clockSkewSeconds,
              };
        await expect(
          verifyOutcome(
            tokenWithJson({ alg: 'ES256', kid: 'kid' }, githubClaims(overrides)),
            verifyOptions,
          ),
        ).resolves.toEqual({ ok: false, reason });
      }),
    );
  });

  it('enforces provider-specific JWT id requirements', async () => {
    await expect(
      verifyOutcome(tokenWithJson({ alg: 'ES256', kid: 'kid' }, githubClaims({ jti: undefined })), {
        expectedAudience: audience,
        nowSeconds: now,
        fetchJwks: failFetch,
      }),
    ).resolves.toEqual({ ok: false, reason: 'missing jwt id' });
    await expect(
      verifyOutcome(tokenWithJson({ alg: 'ES256', kid: 'kid' }, githubClaims({ jti: '' })), {
        expectedAudience: audience,
        nowSeconds: now,
        fetchJwks: failFetch,
      }),
    ).resolves.toEqual({ ok: false, reason: 'invalid jwt id' });
  });

  it('verifies ES256 GitHub tokens and preserves normalized claims', async () => {
    const fixture = await createFixture(githubIssuer);
    const token = await signJwt(fixture, {
      ...githubClaims({
        exp: now - 59,
        repository: 'tarlane-dev/registry',
        workflow_ref: 'tarlane-dev/registry/.github/workflows/publish.yml@refs/heads/main',
      }),
    });
    await expect(
      verifyOutcome(token, {
        expectedAudience: audience,
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture),
      }),
    ).resolves.toEqual({
      ok: true,
      jwt: {
        issuer: githubIssuer,
        subject: 'repo:tarlane-dev/registry',
        audience,
        expiresAt: now - 59,
        issuedAt: now - 30,
        notBefore: now - 30,
        jwtId: 'jwt-id',
        claims: {
          ...githubClaims({
            exp: now - 59,
            repository: 'tarlane-dev/registry',
            workflow_ref: 'tarlane-dev/registry/.github/workflows/publish.yml@refs/heads/main',
          }),
        },
      },
    });
  });

  it('verifies RS256 GitHub tokens with array audiences and omitted optional time claims', async () => {
    const fixture = await createFixture(githubIssuer, 'RS256');
    const token = await signJwt(
      fixture,
      githubClaims({
        aud: ['npm:other', audience],
        iat: undefined,
        nbf: undefined,
      }),
    );
    await expect(
      verifyOutcome(token, {
        expectedAudience: audience,
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture),
      }),
    ).resolves.toMatchObject({
      ok: true,
      jwt: {
        issuer: githubIssuer,
        audience: ['npm:other', audience],
        issuedAt: null,
        notBefore: null,
      },
    });
  });

  it('caches provider discovery and JWKS keys between verifications', async () => {
    const fixture = await createFixture(githubIssuer);
    const tokenA = await signJwt(
      fixture,
      githubClaims({ jti: `jwt-cache-a-${crypto.randomUUID()}` }),
    );
    const tokenB = await signJwt(
      fixture,
      githubClaims({ jti: `jwt-cache-b-${crypto.randomUUID()}` }),
    );
    const fetchJwks = vi.fn<typeof fetch>(createMockOidcFetch(fixture));
    const cacheKey = `jwt-cache-${crypto.randomUUID()}`;
    await expect(
      verifyOutcome(tokenA, {
        expectedAudience: audience,
        nowSeconds: now,
        fetchJwks,
        cacheKey,
      }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      verifyOutcome(tokenB, {
        expectedAudience: audience,
        nowSeconds: now,
        fetchJwks,
        cacheKey,
      }),
    ).resolves.toMatchObject({ ok: true });

    expect(fetchJwks).toHaveBeenCalledTimes(2);
  });

  it('caches JWKS documents between unknown key lookups', async () => {
    const fixture = await createFixture(githubIssuer);
    const tokenA = await signJwt(
      fixture,
      githubClaims({ jti: `jwt-missing-key-a-${crypto.randomUUID()}` }),
      {
        kid: `unknown-a-${crypto.randomUUID()}`,
      },
    );
    const tokenB = await signJwt(
      fixture,
      githubClaims({ jti: `jwt-missing-key-b-${crypto.randomUUID()}` }),
      {
        kid: `unknown-b-${crypto.randomUUID()}`,
      },
    );
    const fetchJwks = vi.fn<typeof fetch>(createMockOidcFetch(fixture));
    const cacheKey = `jwt-missing-key-${crypto.randomUUID()}`;
    await expect(
      verifyOutcome(tokenA, {
        expectedAudience: audience,
        nowSeconds: now,
        fetchJwks,
        cacheKey,
      }),
    ).resolves.toEqual({ ok: false, reason: 'signing key unavailable' });
    await expect(
      verifyOutcome(tokenB, {
        expectedAudience: audience,
        nowSeconds: now,
        fetchJwks,
        cacheKey,
      }),
    ).resolves.toEqual({ ok: false, reason: 'signing key unavailable' });

    expect(fetchJwks).toHaveBeenCalledTimes(2);
  });

  it.live('uses the current clock and the default issuer transport when options omit them', () =>
    Effect.gen(function* () {
      const fixture = yield* Effect.promise(() => createFixture(githubIssuer));
      const nowMs = yield* Clock.currentTimeMillis;
      const exp = Math.floor(nowMs / 1000) + 300;
      const token = yield* Effect.promise(() =>
        signJwt(
          fixture,
          githubClaims({
            exp,
            iat: undefined,
            nbf: undefined,
          }),
        ),
      );
      const keys = OidcKeys.layerNoDeps.pipe(
        Layer.provide([
          UpstreamHttp.layer.pipe(Layer.provide(PublicDns.layerStatic({}, ['104.16.0.1']))),
          TrustedIssuerHttp.layerTest(createMockOidcFetch(fixture)),
        ]),
      );
      const result = yield* verifyOidcJwt(token, { expectedAudience: audience }).pipe(
        Effect.map((jwt) => ({ ok: true as const, jwt })),
        Effect.provide(keys),
      );
      expect(result).toMatchObject({
        ok: true,
        jwt: {
          issuer: githubIssuer,
          expiresAt: exp,
          issuedAt: null,
          notBefore: null,
        },
      });
    }),
  );

  it('verifies CircleCI tokens without a jti', async () => {
    const fixture = await createFixture(circleCiIssuer);
    const token = await signJwt(fixture, circleCiClaims({ jti: undefined }));
    await expect(
      verifyOutcome(token, {
        expectedAudience: audience,
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture),
      }),
    ).resolves.toMatchObject({ ok: true, jwt: { issuer: circleCiIssuer, jwtId: null } });
  });

  it('verifies Vercel tokens against the global JWKS without per-team discovery', async () => {
    const globalJwks = 'https://oidc.vercel.com/.well-known/jwks';
    const fixture = await createFixture('https://oidc.vercel.com');
    const requested: Array<string> = [];
    const fetchJwks: typeof fetch = async (url) => {
      const href = requestUrl(url);
      requested.push(href);
      return href === globalJwks
        ? Response.json({ keys: [fixture.publicJwk] })
        : new Response('nope', { status: 404 });
    };
    const cacheKey = `jwt-vercel-${crypto.randomUUID()}`;
    const slugs = ['acme', 'other-team', 'random-slug-1', 'random-slug-2'];
    const signed = await Promise.all(
      slugs.map(async (slug) => ({
        slug,
        token: await signJwt(
          fixture,
          githubClaims({ iss: `https://oidc.vercel.com/${slug}`, jti: `vercel-${slug}` }),
        ),
      })),
    );
    await signed.reduce(async (previous, { slug, token }) => {
      await previous;
      await expect(
        verifyOutcome(token, { expectedAudience: audience, nowSeconds: now, fetchJwks, cacheKey }),
      ).resolves.toMatchObject({ ok: true, jwt: { issuer: `https://oidc.vercel.com/${slug}` } });
    }, Promise.resolve());

    // One JWKS fetch serves every slug: no discovery, no per-slug cache entries.
    expect(requested).toEqual([globalJwks]);
  });

  it('still rejects Vercel issuers outside the allowed patterns without fetching', async () => {
    const fixture = await createFixture('https://oidc.vercel.com');
    const issuers = [
      'https://oidc.vercel.com/UPPER',
      'https://oidc.vercel.com/a/b',
      'https://oidc.vercel.com.evil.test',
    ];
    await Promise.all(
      issuers.map(async (issuer) => {
        const token = await signJwt(fixture, githubClaims({ iss: issuer }));
        await expect(
          verifyOutcome(token, {
            expectedAudience: audience,
            nowSeconds: now,
            fetchJwks: failFetch,
          }),
        ).resolves.toEqual({ ok: false, reason: 'unsupported issuer' });
      }),
    );
  });

  it('bounds the discovery and JWKS caches', async () => {
    const fixture = await createFixture(githubIssuer);
    const fetchJwks = vi.fn<typeof fetch>(createMockOidcFetch(fixture));
    const prefix = `jwt-bounded-${crypto.randomUUID()}`;
    const verifyWith = async (index: number) =>
      verifyOutcome(
        await signJwt(fixture, githubClaims({ jti: `bounded-${index}-${crypto.randomUUID()}` })),
        {
          expectedAudience: audience,
          nowSeconds: now,
          fetchJwks,
          cacheKey: `${prefix}-${index}`,
        },
      );

    await Array.from({ length: 70 }, (_, index) => index).reduce(async (previous, index) => {
      await previous;
      await expect(verifyWith(index)).resolves.toMatchObject({ ok: true });
    }, Promise.resolve());

    expect(fetchJwks).toHaveBeenCalledTimes(140);

    // Recent entries are still cached, the oldest ones were evicted.
    await verifyWith(69);
    expect(fetchJwks).toHaveBeenCalledTimes(140);
    await verifyWith(0);
    expect(fetchJwks).toHaveBeenCalledTimes(142);
  });

  it('rejects tokens when discovery or JWKS metadata is unavailable', async () => {
    const fixture = await createFixture(githubIssuer);
    const token = await signJwt(fixture, githubClaims());
    const unavailableCases: Array<MockFetchOptions> = [
      { discoveryStatus: 500 },
      { discoveryThrows: true },
      { discoveryBody: null },
      { discoveryBody: { issuer: githubIssuer } },
      { jwksUri: 'https://keys.example.test/.well-known/jwks' },
      { jwksUri: 'not a url' },
      { jwksStatus: 500 },
      { jwksBody: null },
      { jwksBody: { keys: {} } },
      { jwksBody: { keys: [] } },
      { publicJwk: { ...fixture.publicJwk, alg: 'RS256' } },
    ];
    await Promise.all(
      unavailableCases.map(async (options) => {
        await expect(
          verifyOutcome(token, {
            expectedAudience: audience,
            nowSeconds: now,
            fetchJwks: createMockOidcFetch(fixture, options),
          }),
        ).resolves.toEqual({ ok: false, reason: 'signing key unavailable' });
      }),
    );
  });

  it('rejects malformed matching JWKs without accepting the token', async () => {
    const fixture = await createFixture(githubIssuer);
    const token = await signJwt(fixture, githubClaims());
    await expect(
      verifyOutcome(token, {
        expectedAudience: audience,
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture, {
          jwksBody: { keys: [{ kid: fixture.kid, alg: 'ES256', kty: 'EC', crv: 'P-256' }] },
        }),
      }),
    ).resolves.toEqual({ ok: false, reason: 'malformed token' });
  });

  it('rejects tokens signed with a different key', async () => {
    const fixture = await createFixture(githubIssuer);
    const token = await signJwt(fixture, githubClaims());
    const parts = token.split('.');
    const signature = parts[2] ?? '';
    const signatureBytes = base64UrlDecode(signature);
    signatureBytes[0] = (signatureBytes[0] ?? 0) ^ 1;
    const tamperedToken = `${parts[0]}.${parts[1]}.${base64UrlEncode(signatureBytes)}`;
    await expect(
      verifyOutcome(tamperedToken, {
        expectedAudience: audience,
        nowSeconds: now,
        fetchJwks: createMockOidcFetch(fixture),
      }),
    ).resolves.toEqual({ ok: false, reason: 'invalid signature' });
  });
});

function assertCryptoKeyPair(value: CryptoKey | CryptoKeyPair): CryptoKeyPair {
  if ('privateKey' in value && 'publicKey' in value) {
    return value;
  }

  throw new Error('expected CryptoKeyPair');
}

async function exportJwk(key: CryptoKey): Promise<JsonRecord> {
  const exported = await crypto.subtle.exportKey('jwk', key);
  if (!isJsonRecord(exported)) {
    throw new Error('expected JSON JWK');
  }

  return exported;
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }

  if (input instanceof URL) {
    return input.href;
  }

  return input.url;
}

async function createFixture(issuer: string, alg: JwtAlgorithm = 'ES256'): Promise<JwksFixture> {
  const kid = `kid-${crypto.randomUUID()}`;
  const keyPair = assertCryptoKeyPair(
    alg === 'ES256'
      ? await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
          'sign',
          'verify',
        ])
      : await crypto.subtle.generateKey(
          {
            name: 'RSASSA-PKCS1-v1_5',
            modulusLength: 2048,
            publicExponent: new Uint8Array([1, 0, 1]),
            hash: 'SHA-256',
          },
          true,
          ['sign', 'verify'],
        ),
  );
  const publicJwk = await exportJwk(keyPair.publicKey);
  return {
    issuer,
    kid,
    alg,
    privateKey: keyPair.privateKey,
    publicJwk: { ...publicJwk, kid, alg, use: 'sig' },
  };
}

async function signJwt(
  fixture: JwksFixture,
  claims: ClaimMap,
  headerOverrides: { alg?: string; kid?: string | undefined } = {},
): Promise<string> {
  const kid =
    headerOverrides.kid === undefined && 'kid' in headerOverrides
      ? {}
      : { kid: headerOverrides.kid ?? fixture.kid };
  const encodedHeader = base64UrlEncodeJson({
    typ: 'JWT',
    alg: headerOverrides.alg ?? fixture.alg,
    ...kid,
  });
  const encodedPayload = base64UrlEncodeJson(claims);
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = await crypto.subtle.sign(
    signingAlgorithm(fixture.alg),
    fixture.privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

function createMockOidcFetch(fixture: JwksFixture, options: MockFetchOptions = {}): typeof fetch {
  return async (url: RequestInfo | URL) => {
    const href = requestUrl(url);
    const jwksUri = options.jwksUri ?? `${fixture.issuer}/.well-known/jwks`;
    if (href === `${fixture.issuer}/.well-known/openid-configuration`) {
      if (options.discoveryThrows) {
        throw new Error('forced discovery failure');
      }

      if (options.discoveryStatus !== undefined) {
        return new Response('discovery unavailable', { status: options.discoveryStatus });
      }

      return Response.json(
        Object.hasOwn(options, 'discoveryBody') ? options.discoveryBody : { jwks_uri: jwksUri },
      );
    }

    if (href === jwksUri) {
      if (options.jwksStatus !== undefined) {
        return new Response('jwks unavailable', { status: options.jwksStatus });
      }

      return Response.json(
        Object.hasOwn(options, 'jwksBody')
          ? options.jwksBody
          : { keys: [options.publicJwk ?? fixture.publicJwk] },
      );
    }

    return new Response('not found', { status: 404 });
  };
}

function githubClaims(overrides: ClaimMap = {}) {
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

function circleCiClaims(overrides: ClaimMap = {}) {
  return {
    iss: circleCiIssuer,
    sub: 'org/123e4567-e89b-12d3-a456-426614174000/project/registry/user/test',
    aud: audience,
    exp: now + 300,
    iat: now - 30,
    nbf: now - 30,
    ...overrides,
  };
}

/**
 * Temporarily makes the GitHub workload adapter claim an issuer for which it cannot build a
 * discovery URL.
 */
async function withProviderWithoutDiscovery(
  issuer: string,
  callback: () => Promise<void>,
): Promise<void> {
  const adapter = getWorkloadProviderAdapter('github');
  if (adapter === null) {
    throw new Error('github workload adapter missing');
  }

  const matchesIssuer = vi
    .spyOn(adapter, 'matchesIssuer')
    .mockImplementation((candidate) => candidate === issuer);
  const discoveryUrl = vi.spyOn(adapter, 'discoveryUrl').mockReturnValue(null);

  try {
    await callback();
  } finally {
    matchesIssuer.mockRestore();
    discoveryUrl.mockRestore();
  }
}

function tokenWithJson(header: unknown, payload: unknown): string {
  return `${base64UrlEncodeJson(header)}.${base64UrlEncodeJson(payload)}.${base64UrlEncode(
    new TextEncoder().encode('signature'),
  )}`;
}

function signingAlgorithm(alg: JwtAlgorithm): Parameters<typeof crypto.subtle.sign>[0] {
  if (alg === 'ES256') {
    return { name: 'ECDSA', hash: 'SHA-256' };
  }

  return { name: 'RSASSA-PKCS1-v1_5' };
}

function base64UrlEncodeJson(value: unknown): string {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function base64UrlDecode(value: string): Uint8Array {
  const base64 = value.replaceAll('-', '+').replaceAll('_', '/');
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes;
}

const failFetch = (() => {
  throw new Error('verification should not fetch JWKS for this token');
}) as typeof fetch;
