import type { HttpClient } from 'effect/http';

import { Context, Effect, Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';

/**
 * Answers one request recorded by `layerTestHttpClient`. A rejection or throw fails the request
 * with a transport error.
 */
export type TestHttpHandler = (request: Request) => Response | Promise<Response>;

/**
 * Recorder for the requests a `layerTestHttpClient` client has received.
 */
export type TestHttpClient = {
  /**
   * Clones of the requests received so far, in order. Their bodies are still unread, so tests can
   * assert on them.
   */
  readonly requests: ReadonlyArray<Request>;
};

/**
 * Service giving tests access to the requests seen by `layerTestHttpClient`.
 */
export class TestHttpClientRef extends Context.Service<TestHttpClientRef, TestHttpClient>()(
  '@tarlane/net/test/TestHttpClientRef',
) {}

/**
 * `HttpClient` that answers from `handler` and records every request.
 *
 * Nothing leaves the process: the client is the real Fetch-based client with `fetch` replaced by
 * the handler. Read the recorded requests through `TestHttpClientRef`. A handler that throws or
 * rejects fails the request.
 */
export function layerTestHttpClient(
  handler: TestHttpHandler,
): Layer.Layer<HttpClient.HttpClient | TestHttpClientRef> {
  return Layer.unwrap(
    Effect.sync(() => {
      const requests: Array<Request> = [];
      /**
       * Records a clone of the request, then answers from the handler.
       */
      const testFetch: typeof globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        const baseInit: RequestInit = {
          method: request.method,
          headers: request.headers,
        };
        if (init?.redirect !== undefined) {
          baseInit.redirect = init.redirect;
        }

        if (request.body === null) {
          requests.push(new Request(request.url, baseInit));
          return handler(request);
        }

        const body = await request.arrayBuffer();
        requests.push(new Request(request.url, { ...baseInit, body: body.slice(0) }));
        return handler(new Request(request.url, { ...baseInit, body: body.slice(0) }));
      };
      return Layer.merge(
        Layer.succeed(TestHttpClientRef, { requests }),
        FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, testFetch))),
      );
    }),
  );
}
