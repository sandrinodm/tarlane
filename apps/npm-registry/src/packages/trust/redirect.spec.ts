import { describe, expect, it } from '@effect/vitest';
import { layerPublicHttpClientNoDeps, PublicDns, PublicFetch } from '@tarlane/net/effect';
import {
  resolveTrustedPublisherIdentity,
  TrustedPublisherIdentityUnresolved,
} from '@tarlane/trusted-publishing/effect';
import { Effect, Layer } from 'effect';

/**
 * Public addresses for the hosts of the scenario.
 */
const dns = PublicDns.layerStatic({
  'api.github.com': ['140.82.112.5'],
  'elsewhere.example.com': ['104.16.0.1'],
});

describe('identity resolution through the SSRF-guarded client', () => {
  it.effect(
    'rejects a redirected repository answer instead of accepting ids from another host',
    () => {
      const requested: Array<string> = [];
      const fetch: typeof globalThis.fetch = async (input) => {
        const url =
          input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url);
        requested.push(url.href);

        return url.hostname === 'api.github.com'
          ? new Response(null, {
              status: 302,
              headers: { Location: 'https://elsewhere.example.com/repo' },
            })
          : Response.json({ id: 42, owner: { id: 7 } });
      };
      return Effect.gen(function* () {
        const error = yield* Effect.flip(
          resolveTrustedPublisherIdentity({
            provider: 'github',
            claims: { repository: 'acme/widget' },
          }),
        );
        expect(error).toBeInstanceOf(TrustedPublisherIdentityUnresolved);
        expect(requested).toEqual(['https://api.github.com/repos/acme/widget']);
      }).pipe(
        Effect.provide(layerPublicHttpClientNoDeps.pipe(Layer.provide(dns))),
        Effect.provideService(PublicFetch, fetch),
      );
    },
  );
});
