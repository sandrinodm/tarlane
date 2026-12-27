import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';

import { layerTestHttpClient, TestHttpClientRef } from './http-client.ts';

describe('layerTestHttpClient', () => {
  it.effect('answers from the handler and records every request in order', () =>
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const first = yield* client.execute(
        HttpClientRequest.post('https://upstream.test/a').pipe(
          HttpClientRequest.setHeader('X-Test', '1'),
          HttpClientRequest.bodyText('payload', 'text/plain'),
        ),
      );
      const second = yield* client.get('https://upstream.test/b');
      const { requests } = yield* TestHttpClientRef;

      expect(yield* first.text).toBe('echo:/a');
      expect(second.status).toBe(204);
      expect(
        requests.map((request) => `${request.method} ${new URL(request.url).pathname}`),
      ).toEqual(['POST /a', 'GET /b']);
      expect(requests[0]?.headers.get('x-test')).toBe('1');
      expect(yield* Effect.promise(() => requests[0]!.text())).toBe('payload');
    }).pipe(
      Effect.provide(
        layerTestHttpClient((request) =>
          request.method === 'POST'
            ? new Response(`echo:${new URL(request.url).pathname}`)
            : new Response(null, { status: 204 }),
        ),
      ),
    ),
  );

  it.effect('fails the request when the handler throws', () =>
    Effect.gen(function* () {
      const error = yield* HttpClient.HttpClient.use((client) =>
        client.get('https://upstream.test/'),
      ).pipe(Effect.flip);
      expect(error._tag).toBe('HttpClientError');
    }).pipe(
      Effect.provide(
        layerTestHttpClient(() => {
          throw new Error('no handler');
        }),
      ),
    ),
  );

  it.effect('starts with no requests for every layer build', () =>
    Effect.gen(function* () {
      const { requests } = yield* TestHttpClientRef;
      expect(requests).toHaveLength(0);
    }).pipe(Effect.provide(layerTestHttpClient(() => new Response('ok')))),
  );
});
