import { describe, expect, it } from '@effect/vitest';
import { DnsLookupError, PublicDns } from '@tarlane/net/effect';
import { detectWorkloadProviderByIssuer } from '@tarlane/trusted-publishing';
import { Duration, Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, vi } from 'vitest';

import type { SigningKeyRequest } from './jwt.ts';

import { createOidcTestIssuer, mockOidcFetch, signOidcTestJwt } from '../test/oidc.ts';
import { UpstreamHttp } from '../upstreams/http.ts';
import { OidcKeys } from './jwt.ts';
import { TrustedIssuerHttp } from './trusted-issuer.ts';

const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Extracts a URL string from a `fetch` input parameter.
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
 * Builds the key lookup request for the GitHub issuer.
 */
function githubRequest(
  kid: string,
  extra: Pick<SigningKeyRequest, 'fetchJwks' | 'cacheKey'>,
): SigningKeyRequest {
  const provider = detectWorkloadProviderByIssuer(GITHUB_ISSUER);
  expect(provider).not.toBeNull();
  return { provider: provider!, issuer: GITHUB_ISSUER, kid, alg: 'ES256', ...extra };
}

/**
 * The trusted issuer transport of lookups that must not use it.
 */
const unusedTrustedFetch: typeof fetch = async () => {
  throw new Error('the trusted issuer client must not be used');
};

/**
 * `OidcKeys` over guarded DNS and a trusted issuer client with a fake `fetch`.
 */
function keysLayer(dns: Layer.Layer<PublicDns>, trustedFetch: typeof fetch) {
  const upstream = UpstreamHttp.layer.pipe(Layer.provide(dns));
  return OidcKeys.layerNoDeps.pipe(
    Layer.provide([upstream, TrustedIssuerHttp.layerTest(trustedFetch)]),
  );
}

/**
 * Runs a lookup against a fresh `OidcKeys`; unknown issuer hosts use the given static DNS answers.
 */
function lookup(request: SigningKeyRequest, answers: Record<string, Array<string>> = {}) {
  return lookupWithDns(request, PublicDns.layerStatic(answers, ['104.16.0.1']));
}

/**
 * Runs one lookup with an observable DNS layer and the trusted issuer client's `fetch`.
 */
function lookupWithDns(
  request: SigningKeyRequest,
  dns: Layer.Layer<PublicDns>,
  trustedFetch = unusedTrustedFetch,
) {
  return OidcKeys.use((keys) => keys.keyFor(request)).pipe(
    Effect.provide(keysLayer(dns, trustedFetch)),
  );
}

/**
 * Unknown issuer hosts retain the guarded path if another adapter is added.
 */
const CONFIGURED_ISSUER = 'https://configured.example.com';

/**
 * An adapter seam representing a future user-configurable issuer.
 */
function configuredRequest(kid: string): SigningKeyRequest {
  return {
    ...githubRequest(kid, { fetchJwks: undefined, cacheKey: undefined }),
    issuer: CONFIGURED_ISSUER,
    provider: {
      discoveryUrl: () => `${CONFIGURED_ISSUER}/.well-known/openid-configuration`,
      allowsJwksUri: (_issuer, url) => url.startsWith(`${CONFIGURED_ISSUER}/`),
    },
  };
}

/**
 * A resolver outage must not affect any fixed-host provider request.
 */
function failingDns() {
  const resolve = vi.fn<(hostname: string) => Effect.Effect<Array<string>, DnsLookupError>>(
    (hostname: string) =>
      Effect.fail(
        new DnsLookupError({ hostname, reason: 'transport', message: 'resolver unavailable' }),
      ),
  );
  return { resolve, layer: Layer.succeed(PublicDns, PublicDns.of({ resolve })) };
}

describe('OIDC provider keys', () => {
  it.live('fetches provider documents through the guarded client by default', () =>
    Effect.gen(function* () {
      const issuer = yield* Effect.promise(() => createOidcTestIssuer(CONFIGURED_ISSUER));
      const network = vi.fn<typeof fetch>(mockOidcFetch(issuer));
      vi.stubGlobal('fetch', network);

      const key = yield* lookup(configuredRequest(issuer.kid));
      expect(key).not.toBeNull();
      expect(network).toHaveBeenCalledTimes(2);
    }),
  );

  it.live('never connects when the provider host resolves to a private address', () =>
    Effect.gen(function* () {
      const issuer = yield* Effect.promise(() => createOidcTestIssuer(CONFIGURED_ISSUER));
      const network = vi.fn<typeof fetch>(mockOidcFetch(issuer));
      vi.stubGlobal('fetch', network);

      const key = yield* lookup(configuredRequest(issuer.kid), {
        'configured.example.com': ['10.0.0.5'],
      });
      expect(key).toBeNull();
      expect(network).not.toHaveBeenCalled();
    }),
  );

  it.live('keeps cached keys per service, not per process', () =>
    Effect.gen(function* () {
      const issuer = yield* Effect.promise(() => createOidcTestIssuer(GITHUB_ISSUER));
      const fetchJwks = vi.fn<typeof fetch>(mockOidcFetch(issuer));
      const request = githubRequest(issuer.kid, { fetchJwks, cacheKey: 'same-partition' });
      yield* lookup(request);
      yield* lookup(request);

      expect(fetchJwks).toHaveBeenCalledTimes(4);
    }),
  );

  it.live('does not remember a failed discovery', () =>
    Effect.gen(function* () {
      const issuer = yield* Effect.promise(() => createOidcTestIssuer(GITHUB_ISSUER));
      let healthy = false;
      const working = mockOidcFetch(issuer);
      const fetchJwks = vi.fn<(url: RequestInfo | URL) => Promise<Response>>((url) =>
        healthy ? working(url) : Promise.resolve(new Response('down', { status: 503 })),
      );
      const request = githubRequest(issuer.kid, { fetchJwks, cacheKey: 'recovering' });

      const [firstKey, secondKey] = yield* OidcKeys.use((keys) =>
        Effect.gen(function* () {
          const initial = yield* keys.keyFor(request);
          healthy = true;
          const recovered = yield* keys.keyFor(request);
          return [initial, recovered] as const;
        }),
      ).pipe(
        Effect.provide(keysLayer(PublicDns.layerStatic({}, ['104.16.0.1']), unusedTrustedFetch)),
      );
      expect(firstKey).toBeNull();
      expect(secondKey).not.toBeNull();
    }),
  );

  it.effect('discards imported keys when jwksCache expires or discovery rotates jwks_uri', () =>
    Effect.gen(function* () {
      const firstIssuer = yield* Effect.promise(() => createOidcTestIssuer(GITHUB_ISSUER));
      const secondIssuer = yield* Effect.promise(() => createOidcTestIssuer(GITHUB_ISSUER));
      let jwksUrl = `${GITHUB_ISSUER}/.well-known/jwks-v1`;
      let activeKeys = [firstIssuer.publicJwk];
      const fetchJwks = vi.fn<typeof fetch>(async (input) => {
        const url = requestUrl(input);
        if (url.endsWith('/.well-known/openid-configuration')) {
          return Response.json({ issuer: GITHUB_ISSUER, jwks_uri: jwksUrl });
        }

        if (url === jwksUrl) {
          return Response.json({ keys: activeKeys });
        }

        return new Response('not found', { status: 404 });
      });
      const token = yield* Effect.promise(() =>
        signOidcTestJwt(firstIssuer, {
          iss: GITHUB_ISSUER,
          sub: 'repo:acme/pkg:ref:refs/heads/main',
          aud: 'npm:registry.example.com',
          exp: 2_000_000_000,
          jti: 'jti-1',
        }),
      );
      const req = githubRequest(firstIssuer.kid, { fetchJwks, cacheKey: 'rotation-test' });
      const serviceLayer = keysLayer(PublicDns.layerStatic({}, ['104.16.0.1']), unusedTrustedFetch);
      yield* OidcKeys.use((keys) =>
        Effect.gen(function* () {
          // Verify once to populate discoveryCache, jwksCache, and importedKeys.
          yield* keys.verifyToken(req, token);

          // Advance 9 minutes (still within 10-minute TTL): cached key still verifies.
          yield* TestClock.adjust(Duration.minutes(9));
          activeKeys = [secondIssuer.publicJwk];
          jwksUrl = `${GITHUB_ISSUER}/.well-known/jwks-v2`;
          yield* keys.verifyToken(req, token);

          // Advance 2 more minutes (past 10-minute discovery + JWKS TTL): old key must be gone
          // and rotated jwks_uri must be fetched immediately.
          yield* TestClock.adjust(Duration.minutes(2));
          const error = yield* keys.verifyToken(req, token).pipe(Effect.flip);
          expect(error.reason).toBe('signing key unavailable');
        }),
      ).pipe(Effect.provide(serviceLayer));
    }),
  );

  it.effect('caps jwksCache expiry at the remaining discoveryCache lifetime', () =>
    Effect.gen(function* () {
      const firstIssuer = yield* Effect.promise(() => createOidcTestIssuer(GITHUB_ISSUER));
      const secondIssuer = yield* Effect.promise(() => createOidcTestIssuer(GITHUB_ISSUER));
      let jwksUrl = `${GITHUB_ISSUER}/.well-known/jwks-v1`;
      let failJwks = true;
      const fetchJwks = vi.fn<typeof fetch>(async (input) => {
        const url = requestUrl(input);
        if (url.endsWith('/.well-known/openid-configuration')) {
          return Response.json({ issuer: GITHUB_ISSUER, jwks_uri: jwksUrl });
        }

        if (failJwks) {
          return new Response('down', { status: 503 });
        }

        return Response.json({
          keys: jwksUrl.endsWith('v1') ? [firstIssuer.publicJwk] : [secondIssuer.publicJwk],
        });
      });
      const req = githubRequest(firstIssuer.kid, { fetchJwks, cacheKey: 'cap-test' });
      const serviceLayer = keysLayer(PublicDns.layerStatic({}, ['104.16.0.1']), unusedTrustedFetch);
      yield* OidcKeys.use((keys) =>
        Effect.gen(function* () {
          // t=0: discovery succeeds (expires at t=10m), JWKS fails (not cached).
          expect(yield* keys.keyFor(req)).toBeNull();

          // t=8m: JWKS now succeeds using cached discovery -> jwksCache must expire at t=10m, not t=18m.
          yield* TestClock.adjust(Duration.minutes(8));
          failJwks = false;
          expect(yield* keys.keyFor(req)).not.toBeNull();

          // t=11m: discovery expires and rotates to v2, so the old key is absent.
          jwksUrl = `${GITHUB_ISSUER}/.well-known/jwks-v2`;
          yield* TestClock.adjust(Duration.minutes(3));
          expect(yield* keys.keyFor(req)).toBeNull();
        }),
      ).pipe(Effect.provide(serviceLayer));
    }),
  );
});

describe('trusted issuer document fetching', () => {
  it.live.each([
    GITHUB_ISSUER,
    'https://gitlab.com',
    'https://oidc.circleci.com/org/12345678-1234-1234-1234-123456789abc',
    'https://oidc.vercel.com',
    'https://oidc.vercel.com/team-name',
  ])('fetches every document for %s without invoking DNS', (issuerUrl) =>
    Effect.gen(function* () {
      const issuer = yield* Effect.promise(() => createOidcTestIssuer(issuerUrl));
      const network = vi.fn<typeof fetch>(mockOidcFetch(issuer));
      const dns = failingDns();
      const provider = detectWorkloadProviderByIssuer(issuerUrl)!;
      const key = yield* lookupWithDns(
        {
          provider,
          issuer: issuerUrl,
          kid: issuer.kid,
          alg: 'ES256',
          fetchJwks: undefined,
          cacheKey: undefined,
        },
        dns.layer,
        network,
      );
      expect(key).not.toBeNull();
      expect(dns.resolve).not.toHaveBeenCalled();
      expect(network).toHaveBeenCalledTimes(issuerUrl.includes('oidc.vercel.com') ? 1 : 2);
      for (const [, init] of network.mock.calls) {
        expect(init?.redirect).toBe('manual');
        const headers = new Headers(init?.headers);
        expect(headers.has('traceparent')).toBe(false);
        expect(headers.has('b3')).toBe(false);
      }
    }),
  );

  it.live.each([
    'https://other.example.com/keys',
    'https://token.actions.githubusercontent.com.evil.example/keys',
    'http://token.actions.githubusercontent.com/keys',
    'https://token.actions.githubusercontent.com:444/keys',
    'https://user:secret@token.actions.githubusercontent.com/keys',
    'not a URL',
  ])('refuses a derived fetch URL %s even when an adapter allows it', (url) =>
    Effect.gen(function* () {
      const network = vi.fn<() => Promise<Response>>(async () => Response.json({ keys: [] }));
      const dns = failingDns();
      const request = githubRequest('missing', { fetchJwks: undefined, cacheKey: undefined });
      request.provider = { ...request.provider, pinnedJwksUri: () => url };

      expect(yield* lookupWithDns(request, dns.layer, network)).toBeNull();
      expect(network).not.toHaveBeenCalled();
      expect(dns.resolve).not.toHaveBeenCalled();
    }),
  );

  it.live.each(['jwks_uri', 'token_endpoint', 'userinfo_endpoint', 'end_session_endpoint'])(
    'refuses discovery with an off-host %s before fetching keys',
    (field) =>
      Effect.gen(function* () {
        const issuer = yield* Effect.promise(() => createOidcTestIssuer(GITHUB_ISSUER));
        const network = vi.fn<() => Promise<Response>>(async () =>
          Response.json({
            jwks_uri: `${GITHUB_ISSUER}/keys`,
            [field]: 'https://other.example.com/endpoint',
          }),
        );
        const dns = failingDns();
        expect(
          yield* lookupWithDns(
            githubRequest(issuer.kid, { fetchJwks: undefined, cacheKey: undefined }),
            dns.layer,
            network,
          ),
        ).toBeNull();
        expect(network).toHaveBeenCalledTimes(1);
        expect(dns.resolve).not.toHaveBeenCalled();
      }),
  );

  it.live.each(['discovery', 'jwks'])('refuses a 302 from %s without following it', (stage) =>
    Effect.gen(function* () {
      const issuer = yield* Effect.promise(() => createOidcTestIssuer(GITHUB_ISSUER));
      const working = mockOidcFetch(issuer);
      const network = vi.fn<typeof fetch>(async (url, init) => {
        const discovery = requestUrl(url).endsWith('/openid-configuration');
        if ((stage === 'discovery') === discovery) {
          return new Response('redirect', {
            status: 302,
            headers: { Location: 'https://other.example.com/keys' },
          });
        }

        return working(url, init);
      });
      const dns = failingDns();
      expect(
        yield* lookupWithDns(
          githubRequest(issuer.kid, { fetchJwks: undefined, cacheKey: undefined }),
          dns.layer,
          network,
        ),
      ).toBeNull();
      expect(network).toHaveBeenCalledTimes(stage === 'discovery' ? 1 : 2);
      expect(network.mock.calls.every(([, init]) => init?.redirect === 'manual')).toBe(true);
      expect(dns.resolve).not.toHaveBeenCalled();
    }),
  );

  it.live('still invokes DNS for an unknown issuer and refuses a private answer', () =>
    Effect.gen(function* () {
      const resolve = vi.fn<() => Effect.Effect<Array<string>>>(() => Effect.succeed(['10.0.0.5']));
      const network = vi.fn<() => Promise<Response>>(async () => Response.json({ keys: [] }));
      vi.stubGlobal('fetch', network);

      expect(
        yield* lookupWithDns(
          configuredRequest('missing'),
          Layer.succeed(PublicDns, PublicDns.of({ resolve })),
        ),
      ).toBeNull();
      expect(resolve).toHaveBeenCalledWith('configured.example.com');
      expect(network).not.toHaveBeenCalled();
    }),
  );
});
