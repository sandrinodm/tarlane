import { it } from '@effect/vitest';
import { fetchPublicUrl, PublicDns, PublicFetch } from '@tarlane/net/effect';
import { Effect, Tracer } from 'effect';
import { describe, expect } from 'vite-plus/test';

import { IssuerHttp } from './issuer-http.server.ts';

const issuer = 'https://tenant.example/';

/**
 * Extracts a string URL from any `fetch` input.
 */
function requestInputUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }

  return 'url' in input ? input.url : input.href;
}

describe('trusted issuer transport', () => {
  for (const url of [
    'https://other.example/keys',
    'http://tenant.example/keys',
    'https://user:secret@tenant.example/keys',
    'https://tenant.example:444/keys',
    'https://tenant.example.evil/keys',
  ]) {
    it.effect(`refuses ${url} before transport or DNS`, () =>
      Effect.gen(function* () {
        let requests = 0;
        let lookups = 0;
        const error = yield* IssuerHttp.use((http) => http.request(url)).pipe(
          Effect.provide(IssuerHttp.layer([issuer])),
          Effect.provideService(PublicFetch, () => {
            requests++;
            return Promise.resolve(new Response());
          }),
          Effect.provideService(
            PublicDns,
            PublicDns.of({
              resolve: () =>
                Effect.sync(() => {
                  lookups++;
                  return ['93.184.216.34'];
                }),
            }),
          ),
          Effect.flip,
        );
        expect(error._tag).toBe('UnsafeUrlError');
        expect(requests).toBe(0);
        expect(lookups).toBe(0);
      }),
    );
  }

  it.effect('trusts configured private hosts without DNS and adds no trace headers', () =>
    Effect.gen(function* () {
      let lookups = 0;
      const seen: Array<string> = [];
      yield* IssuerHttp.use((http) => http.request('https://10.0.0.7/keys')).pipe(
        Effect.withSpan('caller'),
        Effect.provide(IssuerHttp.layer(['https://10.0.0.7/'])),
        Effect.provideService(
          PublicDns,
          PublicDns.of({
            resolve: () =>
              Effect.sync(() => {
                lookups++;
                return ['10.0.0.7'];
              }),
          }),
        ),
        Effect.provideService(PublicFetch, (url, init) => {
          seen.push(requestInputUrl(url));
          expect(init?.redirect).toBe('manual');
          const headers = new Headers(init?.headers);
          expect(headers.has('traceparent')).toBe(false);
          expect(headers.has('b3')).toBe(false);
          return Promise.resolve(new Response('{}'));
        }),
      );
      expect(seen).toEqual(['https://10.0.0.7/keys']);
      expect(lookups).toBe(0);
    }),
  );

  it.effect('records a request span annotated with the origin only', () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      yield* IssuerHttp.use((http) =>
        http.request('https://tenant.example/oauth2/v1/token?code=secret'),
      ).pipe(
        Effect.provide(IssuerHttp.layer([issuer])),
        Effect.provideService(PublicFetch, () => Promise.resolve(new Response('{}'))),
        Effect.withTracer(tracer),
      );
      const request = spans.filter((span) => span.name === 'IssuerHttp.request');
      expect(request).toHaveLength(1);
      expect(Object.fromEntries(request[0]?.attributes ?? [])).toEqual({
        origin: 'https://tenant.example',
      });
    }),
  );

  it.effect('normalizes host case and the default HTTPS port', () =>
    Effect.gen(function* () {
      const response = yield* IssuerHttp.use((http) =>
        http.request('https://TENANT.example:443/keys'),
      ).pipe(
        Effect.provide(IssuerHttp.layer([issuer])),
        Effect.provideService(PublicFetch, () => Promise.resolve(new Response('{}'))),
      );
      expect(response.status).toBe(200);
    }),
  );

  for (const url of ['https://hook.example.com/callback', 'https://upstream.example.com/package']) {
    it.effect(`keeps DoH and private-address refusal for user URL ${url}`, () =>
      Effect.gen(function* () {
        const seen: Array<string> = [];
        const error = yield* fetchPublicUrl(url).pipe(
          Effect.provide(PublicDns.layerDoh),
          Effect.provideService(PublicFetch, (input) => {
            const dns = new URL(requestInputUrl(input));
            seen.push(dns.hostname);
            expect(dns.hostname).toBe('cloudflare-dns.com');
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  Status: 0,
                  Answer:
                    dns.searchParams.get('type') === 'A'
                      ? [{ type: 1, data: '10.0.0.7', TTL: 300 }]
                      : [],
                }),
              ),
            );
          }),
          Effect.flip,
        );
        expect(error).toMatchObject({ _tag: 'UnsafeUrlError', reason: 'non_public_address' });
        expect(seen.length).toBeGreaterThan(0);
      }),
    );
  }
});
