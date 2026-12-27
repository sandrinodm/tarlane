import { describe, expect, it } from '@effect/vitest';
import { PublicDns } from '@tarlane/net/effect';
import { Effect, Inspectable, Layer, Schema, Stream } from 'effect';
import { HttpClient, HttpClientResponse, HttpIncomingMessage } from 'effect/http';
import { afterEach, vi } from 'vitest';

import { BoundedTextBuffer, OIDC_DOCUMENT_MAX_BYTES, UpstreamHttp } from '../upstreams/http.ts';
import { fetchTrustedIssuerText, TrustedIssuerHttp } from './trusted-issuer.ts';

const ISSUER_HOST = 'token.actions.githubusercontent.com';
const DOCUMENT_URL = `https://${ISSUER_HOST}/keys`;
const TEST_TIMEOUT_MS = 50;
const FRAGMENTED_TIMEOUT_MS = 60_000;
const FRAGMENTED_WHITESPACE_BYTES = 512 * 1024;
const EMPTY_CHUNK_COUNT = 1024;
const OVERFLOW_CHUNK_BYTES = 256 * 1024;

const decodeJsonText = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

const exactMaxDocumentNetwork: typeof globalThis.fetch = async () =>
  new Response('x'.repeat(OIDC_DOCUMENT_MAX_BYTES));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * Runs the trusted transport over a client layer; defaults to the fetch client with `network` as
 * its fetch.
 */
const readDocumentWith = (
  layer: Layer.Layer<TrustedIssuerHttp>,
  url = DOCUMENT_URL,
  timeoutMs = TEST_TIMEOUT_MS,
) =>
  Effect.gen(function* () {
    const client = yield* TrustedIssuerHttp;
    return yield* fetchTrustedIssuerText(client, ISSUER_HOST, url, timeoutMs);
  }).pipe(Effect.provide(layer));

/**
 * Runs the trusted transport over the production fetch client with a fake `fetch`.
 */
const readDocument = (network: typeof globalThis.fetch, url = DOCUMENT_URL) =>
  readDocumentWith(TrustedIssuerHttp.layerTest(network), url);

/**
 * A client whose responses have no Web `Response` behind them, as a non-fetch backend returns; only
 * status, headers and the byte stream are offered. An iterable is pulled one element at a time; a
 * stream is used as given.
 */
function streamBackend(
  status: number,
  chunks: Iterable<Uint8Array> | Stream.Stream<Uint8Array>,
  headers: Record<string, string> = {},
) {
  const requests: Array<string> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push(request.url);
      const web = HttpClientResponse.fromWeb(request, new Response(null, { status, headers }));
      const response: HttpClientResponse.HttpClientResponse = {
        [HttpClientResponse.TypeId]: HttpClientResponse.TypeId,
        [HttpIncomingMessage.TypeId]: HttpIncomingMessage.TypeId,
        request,
        url: web.url,
        status,
        cookies: web.cookies,
        remoteAddress: web.remoteAddress,
        get headers() {
          return web.headers;
        },
        get json() {
          return web.json;
        },
        get text() {
          return web.text;
        },
        get urlParamsBody() {
          return web.urlParamsBody;
        },
        get arrayBuffer() {
          return web.arrayBuffer;
        },
        get formData() {
          return web.formData;
        },
        get upgrade() {
          return web.upgrade;
        },
        get stream() {
          // Pull one element at a time so iterable batching cannot overwrite
          // a mutable buffer before the consumer receives it.
          return Stream.isStream(chunks) ? chunks : Stream.fromIterable(chunks, { chunkSize: 1 });
        },
        pipe: web.pipe,
        toJSON: () => web.toJSON(),
        toString: () => web.toString(),
        [Inspectable.NodeInspectSymbol]: () => web[Inspectable.NodeInspectSymbol](),
      };
      return response;
    }),
  );
  return { requests, layer: Layer.succeed(TrustedIssuerHttp, TrustedIssuerHttp.of(client)) };
}

describe('trusted issuer transport bounds', () => {
  it.live('accepts uppercase hosts and the explicit default HTTPS port', () =>
    Effect.gen(function* () {
      const network = vi.fn<typeof globalThis.fetch>(async () => new Response('document'));
      expect(
        yield* readDocument(network, 'https://TOKEN.ACTIONS.GITHUBUSERCONTENT.COM:443/keys'),
      ).toBe('document');
      expect(network).toHaveBeenCalledTimes(1);
    }),
  );

  it.live.each(['headers', 'body'])(
    'keeps the timeout over stalled %s and aborts the transport',
    (stage) =>
      Effect.gen(function* () {
        let signal: AbortSignal | null | undefined;
        let bodyAborted = false;
        const network = (_input: RequestInfo | URL, init?: RequestInit) => {
          signal = init?.signal;
          if (stage === 'headers') {
            return new Promise<Response>(() => {});
          }

          return Promise.resolve(
            new Response(
              new ReadableStream({
                start: (controller) => {
                  signal?.addEventListener(
                    'abort',
                    () => {
                      bodyAborted = true;
                      controller.error(signal?.reason);
                    },
                    { once: true },
                  );
                },
              }),
            ),
          );
        };
        const error = yield* readDocument(network).pipe(Effect.flip);
        expect(error._tag).toBe('UpstreamError');
        expect(signal?.aborted).toBe(true);
        if (stage === 'body') {
          expect(bodyAborted).toBe(true);
        }
      }),
  );

  it.live.each(['declared', 'streamed'])(
    'keeps the one MiB limit for %s bodies and cancels overflow',
    (kind) =>
      Effect.gen(function* () {
        let cancelled = false;
        let pulls = 0;
        const network = async () =>
          new Response(
            new ReadableStream(
              {
                pull: (controller) => {
                  pulls += 1;
                  controller.enqueue(new Uint8Array(OIDC_DOCUMENT_MAX_BYTES + 1));
                },
                cancel: () => {
                  cancelled = true;
                },
              },
              { highWaterMark: 0 },
            ),
            {
              headers:
                kind === 'declared'
                  ? { 'Content-Length': String(OIDC_DOCUMENT_MAX_BYTES + 1) }
                  : {},
            },
          );
        const error = yield* readDocument(network).pipe(Effect.flip);
        expect(error._tag).toBe('UpstreamError');
        expect(cancelled).toBe(true);
        expect(pulls).toBe(kind === 'declared' ? 0 : 1);
      }),
  );

  it.live('accepts a document exactly at the byte limit', () =>
    Effect.gen(function* () {
      expect((yield* readDocument(exactMaxDocumentNetwork))?.length).toBe(OIDC_DOCUMENT_MAX_BYTES);
    }),
  );

  it.live('reads a document from a client that is not fetch-backed', () =>
    Effect.gen(function* () {
      const encoder = new TextEncoder();
      const backend = streamBackend(200, [encoder.encode('{"keys":'), encoder.encode('[]}')]);
      expect(yield* readDocumentWith(backend.layer)).toBe('{"keys":[]}');
      expect(backend.requests).toEqual([DOCUMENT_URL]);
    }),
  );

  it.live(
    'coalesces 512 KiB of non-fetch single-byte chunks into bounded owned buffers',
    () =>
      Effect.gen(function* () {
        // The allocation bound of the buffer itself is pinned in `http.spec.ts` ("BoundedTextBuffer"); this spec pins
        // that the non-fetch reader hands every byte to that buffer and decodes it once.
        const append = vi.spyOn(BoundedTextBuffer.prototype, 'append');
        const decode = vi.spyOn(BoundedTextBuffer.prototype, 'text');
        const text = ' '.repeat(FRAGMENTED_WHITESPACE_BYTES) + '{}';
        function* chunks() {
          for (const byte of new TextEncoder().encode(text)) {
            yield Uint8Array.of(byte);
          }
        }
        const backend = streamBackend(200, chunks());
        const result = yield* readDocumentWith(backend.layer, DOCUMENT_URL, FRAGMENTED_TIMEOUT_MS);
        expect(result).toBe(text);
        expect(decodeJsonText(result!)).toEqual({});
        expect(append).toHaveBeenCalledTimes(text.length);
        expect(decode).toHaveBeenCalledTimes(1);
      }),
    { timeout: FRAGMENTED_TIMEOUT_MS },
  );

  it.live('copies reused non-fetch chunks before reading the next element', () =>
    Effect.gen(function* () {
      const text = '{"keys":[],"name":"é€😀"}';
      const shared = new Uint8Array(1);
      function* chunks() {
        for (const byte of new TextEncoder().encode(text)) {
          shared[0] = byte;
          yield shared;
        }
      }
      const backend = streamBackend(200, chunks());
      expect(yield* readDocumentWith(backend.layer)).toBe(text);
    }),
  );

  it.live('ignores empty non-fetch chunks without retaining buffers', () =>
    Effect.gen(function* () {
      // Empty chunks sit between bytes of one shared, overwritten buffer. A reader that keeps a list of chunk
      // references (empty or not) ends up with every byte equal to the last one. That empty chunks allocate
      // nothing is pinned on the buffer itself in `http.spec.ts`.
      const text = '{"keys":[],"name":"é€😀"}';
      const bytes = new TextEncoder().encode(text);
      const emptiesPerByte = Math.ceil(EMPTY_CHUNK_COUNT / bytes.length);
      const shared = new Uint8Array(1);
      let empties = 0;
      function* chunks() {
        for (const byte of bytes) {
          for (let index = 0; index < emptiesPerByte; index++) {
            empties += 1;
            yield new Uint8Array(0);
          }

          shared[0] = byte;
          yield shared;
        }

        yield new Uint8Array(0);
      }
      const backend = streamBackend(200, chunks());
      expect(yield* readDocumentWith(backend.layer, DOCUMENT_URL, FRAGMENTED_TIMEOUT_MS)).toBe(
        text,
      );
      expect(empties).toBeGreaterThanOrEqual(EMPTY_CHUNK_COUNT);
    }),
  );

  it.live('accepts a non-fetch body exactly at the byte limit', () =>
    Effect.gen(function* () {
      const text = ' '.repeat(OIDC_DOCUMENT_MAX_BYTES - 2) + '{}';
      const bytes = new TextEncoder().encode(text);
      const backend = streamBackend(200, [
        bytes.subarray(0, bytes.length - 1),
        new Uint8Array(0),
        bytes.subarray(-1),
      ]);
      const result = yield* readDocumentWith(backend.layer);
      expect(result?.length).toBe(OIDC_DOCUMENT_MAX_BYTES);
      expect(result).toBe(text);
      expect(decodeJsonText(result!)).toEqual({});
    }),
  );

  it.live.each(['declared', 'streamed'])(
    'keeps the one MiB limit for %s non-fetch bodies',
    (kind) =>
      Effect.gen(function* () {
        const backend =
          kind === 'declared'
            ? streamBackend(200, [], { 'Content-Length': String(OIDC_DOCUMENT_MAX_BYTES + 1) })
            : streamBackend(200, [new Uint8Array(OIDC_DOCUMENT_MAX_BYTES), new Uint8Array(1)]);
        const error = yield* readDocumentWith(backend.layer).pipe(Effect.flip);
        expect(error._tag).toBe('UpstreamError');
        expect(error.cause).toMatchObject({ _tag: 'UpstreamBodyTooLarge' });
      }),
  );

  it.live(
    'stops pulling an endless non-fetch body at the chunk that crosses the limit and finalizes it',
    () =>
      Effect.gen(function* () {
        // Four chunks fill the budget exactly; the fifth crosses it. A reader that only fails after the stream ends
        // never returns from this source and reports the timeout instead.
        const chunk = new Uint8Array(OVERFLOW_CHUNK_BYTES);
        let pulls = 0;
        let finalized = false;
        const endless: Iterable<Uint8Array> = {
          [Symbol.iterator]: () => ({
            next: () => {
              pulls += 1;
              return { done: false, value: chunk };
            },
          }),
        };
        const body = Stream.fromIterable(endless, { chunkSize: 1 }).pipe(
          Stream.ensuring(
            Effect.sync(() => {
              finalized = true;
            }),
          ),
        );
        const backend = streamBackend(200, body);
        const error = yield* readDocumentWith(backend.layer).pipe(Effect.flip);
        expect(error._tag).toBe('UpstreamError');
        expect(error.cause).toMatchObject({
          _tag: 'UpstreamBodyTooLarge',
          maxBytes: OIDC_DOCUMENT_MAX_BYTES,
        });
        expect(pulls).toBe(OIDC_DOCUMENT_MAX_BYTES / OVERFLOW_CHUNK_BYTES + 1);
        expect(finalized).toBe(true);
      }),
  );

  it.live.each([302, 404])('refuses a %s answer from a client that is not fetch-backed', (status) =>
    Effect.gen(function* () {
      const backend = streamBackend(status, [new TextEncoder().encode('{"keys":[]}')]);
      expect(yield* readDocumentWith(backend.layer)).toBeNull();
    }),
  );

  it.live('keeps hook and upstream requests behind DNS and private-address checks', () =>
    Effect.gen(function* () {
      const resolve = vi.fn<(hostname: string) => Effect.Effect<ReadonlyArray<string>>>(() =>
        Effect.succeed(['10.0.0.5']),
      );
      const network = vi.fn<typeof globalThis.fetch>(async () => new Response('must not connect'));
      vi.stubGlobal('fetch', network);
      const guarded = UpstreamHttp.layer.pipe(
        Layer.provide(Layer.succeed(PublicDns, PublicDns.of({ resolve }))),
      );
      const errors = yield* UpstreamHttp.use((http) =>
        Effect.gen(function* () {
          const hook = yield* http
            .fetch(
              new URL('https://hooks.example.com/deliver'),
              { method: 'POST', redirect: 'manual' },
              TEST_TIMEOUT_MS,
            )
            .pipe(Effect.flip);
          const upstream = yield* http
            .fetchText(new URL('https://registry.example.com/pkg'), {}, TEST_TIMEOUT_MS)
            .pipe(Effect.flip);
          return [hook, upstream];
        }),
      ).pipe(Effect.provide(guarded));
      expect(errors.map((error) => error._tag)).toEqual(['UpstreamError', 'UpstreamError']);
      expect(resolve.mock.calls).toEqual([['hooks.example.com'], ['registry.example.com']]);
      expect(network).not.toHaveBeenCalled();
    }),
  );
});
