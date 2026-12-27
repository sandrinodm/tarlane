import type { HttpClientResponse } from 'effect/http';

import { Context, Duration, Effect, Layer, Stream } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';

import type { EndpointProbeResponse } from '../policy/doctor.ts';

import { safeErrorMessage } from '../errors.ts';

/**
 * Maximum body characters retained from a health probe response. Reading stops once they arrived.
 */
const MAX_PROBE_BODY_CHARS = 4096;

/**
 * Per-probe HTTP timeout, covering the headers and the body.
 */
const PROBE_TIMEOUT = Duration.seconds(15);

/**
 * Time given to a new deployment to propagate before a failed probe is repeated.
 */
const PROBE_RETRY_DELAY = Duration.seconds(3);

/**
 * Reads the start of a response body as text and cancels the rest, so an endless or very large body
 * is never buffered.
 */
const readBodyPrefix = Effect.fnUntraced(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  const decoder = new TextDecoder();
  let body = '';
  yield* Stream.runForEachWhile(response.stream, (chunk) =>
    Effect.sync(() => {
      body += decoder.decode(chunk, { stream: true });
      return body.length < MAX_PROBE_BODY_CHARS;
    }),
  ).pipe(Effect.catchReason('HttpClientError', 'EmptyBodyError', () => Effect.void));
  return body.slice(0, MAX_PROBE_BODY_CHARS);
});

/**
 * Shape of the `HealthProber` service.
 */
export interface HealthProberShape {
  /**
   * Sends a credential-free, non-redirecting HTTP GET probe to `url`.
   */
  readonly probeUrl: (url: string) => Effect.Effect<EndpointProbeResponse>;

  /**
   * Waits before a failed probe of a just-applied deployment is repeated.
   */
  readonly waitBeforeRetry: Effect.Effect<void>;
}

/**
 * Recording test controller for `HealthProber`.
 */
export interface TestProberController {
  /**
   * All URLs probed during the test.
   */
  readonly probedUrls: Array<string>;

  /**
   * Test layer implementing `HealthProber`.
   */
  readonly layer: Layer.Layer<HealthProber>;
}

/**
 * Read-only HTTP endpoint prober used by `tarlane doctor` and post-apply health verification.
 */
export class HealthProber extends Context.Service<HealthProber, HealthProberShape>()(
  '@tarlane/cli/HealthProber',
) {
  /**
   * Live implementation built over an Effect `HttpClient`.
   */
  static readonly layerLive = Layer.effect(
    HealthProber,
    Effect.gen(function* () {
      const baseClient = yield* HttpClient.HttpClient;
      const client = HttpClient.transform(baseClient, (effect) =>
        effect.pipe(
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        ),
      );

      const probeUrl = Effect.fn('HealthProber.probeUrl')(function* (
        url: string,
      ): Effect.fn.Return<EndpointProbeResponse> {
        const request = HttpClientRequest.get(url).pipe(
          HttpClientRequest.setHeader('Accept', 'application/json, text/html;q=0.9'),
        );
        return yield* client.execute(request).pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'manual' }),
          Effect.flatMap((response) =>
            readBodyPrefix(response).pipe(
              Effect.map((body): EndpointProbeResponse => {
                const headers: Record<string, string> = {};
                for (const [key, value] of Object.entries(response.headers)) {
                  headers[key.toLowerCase()] = value;
                }

                return {
                  url,
                  status: response.status,
                  headers,
                  body,
                };
              }),
            ),
          ),
          Effect.timeout(PROBE_TIMEOUT),
          Effect.catch((error) =>
            Effect.succeed<EndpointProbeResponse>({
              url,
              status: undefined,
              headers: {},
              body: '',
              transportError: safeErrorMessage(error, 'HTTP probe request failed'),
            }),
          ),
        );
      });
      return { probeUrl, waitBeforeRetry: Effect.sleep(PROBE_RETRY_DELAY) };
    }),
  );

  /**
   * Deterministic test double serving scripted endpoint responses and recording requested URLs.
   * Retries don't wait.
   */
  static makeTest(handler: (url: string) => EndpointProbeResponse): TestProberController {
    const probedUrls: Array<string> = [];
    const layer = Layer.succeed(HealthProber, {
      probeUrl: (url) =>
        Effect.sync(() => {
          probedUrls.push(url);
          return handler(url);
        }),
      waitBeforeRetry: Effect.void,
    });
    return { probedUrls, layer };
  }
}
