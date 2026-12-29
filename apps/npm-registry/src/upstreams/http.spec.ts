import { describe, expect, it } from '@effect/vitest';
import { PublicDns } from '@tarlane/net/effect';
import { Cause, Duration, Effect, Layer, Logger, References, Schema, Tracer } from 'effect';
import { afterEach, vi } from 'vitest';

import type { UpstreamRegistry } from './config.ts';

import {
  BoundedTextBuffer,
  UPSTREAM_METADATA_MAX_BYTES,
  UpstreamHttp,
  fetchUpstreamText,
  parseJsonObject,
  readTextWithLimit,
} from './http.ts';

afterEach(() => {
  vi.unstubAllGlobals();
});

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

/**
 * Live upstream client with every hostname resolving to a public address.
 */
const layer = UpstreamHttp.layer.pipe(Layer.provide(PublicDns.layerStatic({}, ['104.16.0.1'])));

const upstream: UpstreamRegistry = {
  id: 'stalled',
  name: 'stalled',
  url: 'https://upstream.tarlane.dev/',
  requestTimeoutMs: 50,
  onError: 'stop',
  scopes: [],
};

/**
 * Extracts a URL string from a `fetch` input parameter.
 */
function requestInputUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }

  if (input instanceof URL) {
    return input.href;
  }

  return input.url;
}

/**
 * Builds a 200 response whose body never finishes streaming.
 */
function stalledResponse(): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"name":'));
      },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

/**
 * Fetches one upstream path with a 1-second timeout against the live test layer.
 */
function fetchLivePath(path: string) {
  return fetchUpstreamText({ ...upstream, requestTimeoutMs: 1000 }, path, new Headers()).pipe(
    Effect.provide(layer),
  );
}

/**
 * Runs `use` against a test layer that answers from `respond`.
 */
function withTestLayer<A, E>(
  respond: (url: URL, init: RequestInit) => Response | Promise<Response>,
  use: (http: UpstreamHttp['Service']) => Effect.Effect<A, E>,
) {
  return UpstreamHttp.use(use).pipe(Effect.provide(UpstreamHttp.layerTest(respond)));
}

/**
 * Canned responder for the `found` vs `missing` test case.
 */
function respondFoundOrMissing(url: URL): Response {
  return url.pathname === '/found' ? new Response('hello') : new Response('nope', { status: 404 });
}

/**
 * Reads a path from the canned `found`/`missing` test layer.
 */
function readFoundOrMissing(path: string) {
  return withTestLayer(respondFoundOrMissing, (http) =>
    http.fetchText(new URL(`https://upstream.tarlane.dev${path}`), {}, 1000),
  );
}

/**
 * A 200 response that streams `chunks` chunks of `size` bytes and records whether it was cancelled.
 */
function countedResponse(chunks: number, size: number, headers: Record<string, string> = {}) {
  const state = { pulled: 0, cancelled: false };
  const response = new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (state.pulled >= chunks) {
          controller.close();
          return;
        }

        state.pulled += 1;
        controller.enqueue(new Uint8Array(size).fill(97));
      },
      cancel() {
        state.cancelled = true;
      },
    }),
    { status: 200, headers },
  );
  return { state, response };
}

/**
 * Canned responder for the credential-leak failure modes.
 */
function respondWithFailure(failure: 'refused' | 'hang' | 'stall'): Response | Promise<Response> {
  if (failure === 'refused') {
    throw new Error('connection refused');
  }

  if (failure === 'hang') {
    return new Promise<Response>(() => {
      // Intentionally never settles.
    });
  }

  return stalledResponse();
}

/**
 * Streams a string one byte at a time, interleaved with empty chunks.
 */
function fragmentedResponse(text: string, cancelled: () => void): Response {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset === bytes.length) {
          controller.close();
          return;
        }

        controller.enqueue(new Uint8Array(0));
        controller.enqueue(bytes.subarray(offset, ++offset));
      },
      cancel: cancelled,
    }),
  );
}

/**
 * A buffer whose allocator records every requested backing capacity.
 */
function recordedBuffer(maxBytes: number, expectedBytes?: number) {
  const capacities: Array<number> = [];
  const buffer = new BoundedTextBuffer(maxBytes, {
    expectedBytes,
    allocate: (capacity) => {
      capacities.push(capacity);
      return new Uint8Array(capacity);
    },
  });
  return { buffer, capacities };
}

type CapturedLogLine = {
  readonly message: unknown;
  readonly event?: unknown;
  readonly upstreamId?: unknown;
  readonly packagePath?: unknown;
  readonly maxBytes?: unknown;
};

describe('upstream http', () => {
  // These cases wait on real timers (request timeouts), so they use the live clock.
  it.live('bounds JSON body reads by the upstream timeout', () =>
    Effect.gen(function* () {
      vi.stubGlobal(
        'fetch',
        vi.fn<() => Promise<Response>>(async () => stalledResponse()),
      );

      const result = yield* fetchUpstreamText({ ...upstream }, 'left-pad', new Headers()).pipe(
        Effect.provide(layer),
      );
      expect(result.response.status).toBe(502);
      expect(result.text).toBeNull();
    }),
  );

  it.live('maps body stream errors to a synthetic 502 instead of a defect', () =>
    Effect.gen(function* () {
      vi.stubGlobal(
        'fetch',
        vi.fn<() => Promise<Response>>(
          async () =>
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.error(new Error('connection reset'));
                },
              }),
            ),
        ),
      );

      const result = yield* fetchUpstreamText(
        { ...upstream, requestTimeoutMs: 1000 },
        'left-pad',
        new Headers(),
      ).pipe(Effect.provide(layer));
      expect(result.response.status).toBe(502);
    }),
  );

  it.live('reads 2xx bodies and leaves other statuses without text', () =>
    Effect.gen(function* () {
      vi.stubGlobal(
        'fetch',
        vi.fn<(input: RequestInfo | URL) => Promise<Response>>(async (input) =>
          requestInputUrl(input).endsWith('/found')
            ? Response.json({ name: 'left-pad' })
            : new Response('nope', { status: 404 }),
        ),
      );
      const found = yield* fetchLivePath('found');
      const missing = yield* fetchLivePath('missing');

      expect(parseJsonObject(found.text)).toEqual({ name: 'left-pad' });
      expect(missing.response.status).toBe(404);
      expect(missing.text).toBeNull();
    }),
  );

  it.live('refuses upstreams that resolve to private addresses without connecting', () =>
    Effect.gen(function* () {
      const stubbed = vi.fn<() => Promise<Response>>(
        async () => new Response('should not be reached'),
      );
      vi.stubGlobal('fetch', stubbed);
      const privateLayer = UpstreamHttp.layer.pipe(
        Layer.provide(PublicDns.layerStatic({ 'upstream.tarlane.dev': ['10.0.0.5'] })),
      );
      const result = yield* fetchUpstreamText(
        { ...upstream, requestTimeoutMs: 1000 },
        'left-pad',
        new Headers(),
      ).pipe(Effect.provide(privateLayer));
      expect(result.response.status).toBe(502);
      expect(result.text).toBeNull();
      expect(stubbed).not.toHaveBeenCalled();
    }),
  );

  it.live('keeps tarball streaming untimed after headers arrive', () =>
    Effect.gen(function* () {
      vi.stubGlobal(
        'fetch',
        vi.fn<() => Promise<Response>>(async () => stalledResponse()),
      );

      const response = yield* Effect.gen(function* () {
        const http = yield* UpstreamHttp;
        return yield* http.fetch(new URL('https://upstream.tarlane.dev/left-pad.tgz'), {}, 20);
      }).pipe(Effect.provide(layer));
      yield* Effect.sleep(Duration.millis(50));

      expect(response.status).toBe(200);
      const reader = response.body?.getReader();
      expect(yield* Effect.promise(async () => reader?.read())).toMatchObject({ done: false });
      yield* Effect.promise(async () => reader?.cancel());
    }),
  );
});

describe('upstream http test layer', () => {
  it.live('answers requests from the canned response without touching the network', () =>
    Effect.gen(function* () {
      const network = vi.fn<() => Promise<Response>>(
        async () => new Response('should not be reached'),
      );
      vi.stubGlobal('fetch', network);
      const seen: Array<{ url: string; method: string | undefined }> = [];

      const response = yield* withTestLayer(
        (url, init) => {
          seen.push({ url: url.href, method: init.method });
          return new Response('tarball', { status: 200 });
        },
        (http) =>
          http.fetch(new URL('https://upstream.tarlane.dev/left-pad.tgz'), { method: 'GET' }, 1000),
      );

      expect(yield* Effect.promise(() => response.text())).toBe('tarball');
      expect(seen).toEqual([{ url: 'https://upstream.tarlane.dev/left-pad.tgz', method: 'GET' }]);
      expect(network).not.toHaveBeenCalled();
    }),
  );

  it.live('reads 2xx bodies as text and leaves other statuses without text', () =>
    Effect.gen(function* () {
      const found = yield* readFoundOrMissing('/found');
      const missing = yield* readFoundOrMissing('/missing');

      expect(found.text).toBe('hello');
      expect(missing.response.status).toBe(404);
      expect(missing.text).toBeNull();
    }),
  );

  it.live('fails with the upstream timeout when the answer is too slow', () =>
    Effect.gen(function* () {
      const error = yield* withTestLayer(
        () =>
          new Promise<Response>(() => {
            // Intentionally never settles.
          }),
        (http) => Effect.flip(http.fetch(new URL('https://upstream.tarlane.dev/slow'), {}, 20)),
      );
      expect(error).toMatchObject({
        _tag: 'UpstreamError',
        origin: 'https://upstream.tarlane.dev',
      });
      expect(String(error.cause)).toContain('upstream request timed out');
    }),
  );

  it.live('turns a throwing answer into an upstream error', () =>
    Effect.gen(function* () {
      const error = yield* withTestLayer(
        () => {
          throw new Error('connection refused');
        },
        (http) =>
          Effect.flip(http.fetchText(new URL('https://upstream.tarlane.dev/down'), {}, 1000)),
      );
      expect(error).toMatchObject({ _tag: 'UpstreamError' });
    }),
  );

  describe('body limits', () => {
    it.live('cancels a streamed body as soon as it crosses the limit', () =>
      Effect.gen(function* () {
        const { state, response } = countedResponse(1000, 1024);

        const error = yield* withTestLayer(
          () => response,
          (http) =>
            Effect.flip(
              http.fetchText(new URL('https://upstream.tarlane.dev/big'), {}, 1000, 4096),
            ),
        );
        expect(error).toMatchObject({ _tag: 'UpstreamError' });
        expect(encodeUnknownJson(error.cause)).toContain('UpstreamBodyTooLarge');
        expect(state.cancelled).toBe(true);
        expect(state.pulled).toBeLessThan(20);
      }),
    );

    it.live('refuses a declared length over the limit without reading', () =>
      Effect.gen(function* () {
        const { state, response } = countedResponse(10, 1024, { 'Content-Length': '999999' });

        const error = yield* withTestLayer(
          () => response,
          (http) =>
            Effect.flip(
              http.fetchText(new URL('https://upstream.tarlane.dev/big'), {}, 1000, 4096),
            ),
        );
        expect(error).toMatchObject({ _tag: 'UpstreamError' });
        expect(state.cancelled).toBe(true);
      }),
    );

    it.live('reads a body exactly at the limit and gives fetchUpstreamText a 502 over it', () =>
      Effect.gen(function* () {
        const exact = yield* withTestLayer(
          () => new Response('x'.repeat(4096)),
          (http) => http.fetchText(new URL('https://upstream.tarlane.dev/ok'), {}, 1000, 4096),
        );
        const over = yield* fetchUpstreamText(
          { ...upstream, requestTimeoutMs: 1000 },
          'big',
          new Headers(),
          {},
          4096,
        ).pipe(Effect.provide(UpstreamHttp.layerTest(() => new Response('x'.repeat(4097)))));

        expect(exact.text).toHaveLength(4096);
        expect(over.response.status).toBe(502);
        expect(over.text).toBeNull();
      }),
    );
  });

  describe('body limit reporting', () => {
    it.live(
      'logs an oversized body as npm.upstream.body_too_large with the upstream id and package path',
      () =>
        Effect.gen(function* () {
          const lines: Array<CapturedLogLine> = [];
          const logger = Logger.make<unknown, void>(({ fiber, message }) => {
            const annotations = fiber.getRef(References.CurrentLogAnnotations);
            lines.push({
              message,
              event: annotations.event,
              upstreamId: annotations.upstreamId,
              packagePath: annotations.packagePath,
              maxBytes: annotations.maxBytes,
            });
          });
          const result = yield* fetchUpstreamText(
            {
              ...upstream,
              id: 'npmjs-big',
              url: 'https://upstream.tarlane.dev/base-secret-Zx9/',
              requestTimeoutMs: 1000,
            },
            '@scope%2fhuge?write=true',
            new Headers(),
            {},
            4096,
          ).pipe(
            Effect.provide([
              UpstreamHttp.layerTest(() => new Response('x'.repeat(4097))),
              Logger.layer([logger]),
            ]),
          );
          expect(result.response.status).toBe(502);
          expect(lines).toEqual([
            expect.objectContaining({
              event: 'npm.upstream.body_too_large',
              upstreamId: 'npmjs-big',
              packagePath: '@scope%2fhuge',
              maxBytes: 4096,
            }),
          ]);
          const serializedLines = encodeUnknownJson(lines);
          expect(serializedLines).not.toContain('base-secret-Zx9');
          expect(serializedLines).not.toContain('write=true');
        }),
    );

    it.live('keeps npm.upstream.request_failed for other failures', () =>
      Effect.gen(function* () {
        const events: Array<unknown> = [];
        const logger = Logger.make<unknown, void>(({ fiber }) => {
          events.push(fiber.getRef(References.CurrentLogAnnotations).event);
        });
        yield* fetchUpstreamText(
          { ...upstream, requestTimeoutMs: 1000 },
          'left-pad',
          new Headers(),
        ).pipe(
          Effect.provide([
            UpstreamHttp.layerTest(() => {
              throw new Error('connection refused');
            }),
            Logger.layer([logger]),
          ]),
        );

        expect(events).toEqual(['npm.upstream.request_failed']);
      }),
    );

    it('fails an aborted read instead of returning the bytes read so far', async () => {
      const controller = new AbortController();
      let pulls = 0;
      const response = new Response(
        new ReadableStream<Uint8Array>({
          pull(stream) {
            pulls += 1;
            stream.enqueue(new TextEncoder().encode('{"name":'));
            if (pulls === 1) {
              controller.abort(new Error('interrupted'));
            }
          },
        }),
      );
      await expect(readTextWithLimit(response, 4096, controller.signal)).rejects.toThrow(
        'upstream body read aborted',
      );
    });
  });

  describe('credentials in URLs', () => {
    const secretUrl = new URL(
      'https://hooks.tarlane.dev/path-secret-Zx9/receive?token=query-secret-Qw7',
    );

    it.live('keeps the path and query out of the error, its log line and the span attributes', () =>
      Effect.gen(function* () {
        const lines: Array<unknown> = [];
        const spans: Array<Tracer.NativeSpan> = [];
        const logger = Logger.make<unknown, void>(({ message, cause }) => {
          lines.push(message, cause.reasons.length > 0 ? Cause.squash(cause) : undefined);
        });
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const error = yield* withTestLayer(
          () => {
            throw new Error('connection refused');
          },
          (http) =>
            http.fetch(secretUrl, {}, 1000).pipe(
              Effect.tapError((failure) =>
                Effect.logWarning('delivery failed', Cause.fail(failure)),
              ),
              Effect.flip,
            ),
        ).pipe(
          Effect.provide(Logger.layer([logger])),
          Effect.provideService(Tracer.Tracer, tracer),
        );
        const everything = encodeUnknownJson([
          error,
          lines,
          spans.map((span) => [span.name, [...span.attributes]]),
        ]);
        expect(everything).not.toContain('path-secret-Zx9');
        expect(everything).not.toContain('query-secret-Qw7');
        expect(everything).toContain('https://hooks.tarlane.dev');
      }),
    );

    it.live.each([
      ['fetchText after a connection error', 'fetchText', 'refused'],
      ['fetch after a timeout', 'fetch', 'hang'],
      ['fetchText after a timeout', 'fetchText', 'hang'],
      ['fetchText after a stalled body', 'fetchText', 'stall'],
    ] as const)('keeps the path and query out of %s', ([, call, failure]) =>
      Effect.gen(function* () {
        const lines: Array<unknown> = [];
        const spans: Array<Tracer.NativeSpan> = [];
        const logger = Logger.make<unknown, void>(({ message, cause }) => {
          lines.push(message, cause.reasons.length > 0 ? Cause.squash(cause) : undefined);
        });
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const error = yield* withTestLayer(
          () => respondWithFailure(failure),
          (http) =>
            (call === 'fetch'
              ? http.fetch(secretUrl, {}, 30).pipe(Effect.asVoid)
              : http.fetchText(secretUrl, {}, 30).pipe(Effect.asVoid)
            ).pipe(
              Effect.tapError((cause) => Effect.logWarning('delivery failed', Cause.fail(cause))),
              Effect.flip,
            ),
        ).pipe(
          Effect.provide(Logger.layer([logger])),
          Effect.provideService(Tracer.Tracer, tracer),
        );
        expect(error).toMatchObject({ _tag: 'UpstreamError', origin: 'https://hooks.tarlane.dev' });
        const everything = encodeUnknownJson([
          error,
          lines,
          spans.map((span) => [span.name, [...span.attributes]]),
        ]);
        expect(everything).not.toContain('path-secret-Zx9');
        expect(everything).not.toContain('query-secret-Qw7');
        expect(everything).toContain('https://hooks.tarlane.dev');
      }),
    );
  });
});

describe('fragmented body allocation', () => {
  // A quarter of the original half MiB scales the same assertions; the explicit timeout covers
  // slow coverage runs on a loaded machine.
  it(
    'coalesces a half MiB of single-byte chunks into a bounded number of buffers',
    { timeout: 30_000 },
    async () => {
      const text = ' '.repeat(128 * 1024) + '{}';
      const capacities: Array<number> = [];
      const result = await readTextWithLimit(
        fragmentedResponse(text, () => {}),
        text.length,
        new AbortController().signal,
        (capacity) => {
          capacities.push(capacity);
          return new Uint8Array(capacity);
        },
      );
      expect(decodeJson(result)).toEqual({});
      // The allocation seam counts every retained staging buffer: logarithmic growth capped at
      // 64 KiB, never one per chunk and never a full-body raw byte copy.
      expect(capacities.length).toBeGreaterThan(0);
      expect(capacities.length).toBeLessThanOrEqual(12);
      expect(Math.max(...capacities)).toBeLessThanOrEqual(64 * 1024);
      expect(capacities.reduce((sum, capacity) => sum + capacity, 0)).toBeLessThan(text.length * 3);
    },
  );

  it(
    'copies every chunk out before reading the next, without relying on the allocation seam',
    { timeout: 30_000 },
    async () => {
      // One shared buffer is overwritten on every pull, and `highWaterMark: 0` only pulls when
      // the reader asks for the next chunk. A reader that keeps references to chunks ends up
      // with every byte equal to the last one; only a reader that copies each chunk before the
      // next read sees the document.
      const text = ' '.repeat(64 * 1024) + '{"ok":true}';
      const bytes = new TextEncoder().encode(text);
      const shared = new Uint8Array(1);
      let offset = 0;
      const response = new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              if (offset === bytes.length) {
                controller.close();
                return;
              }

              shared[0] = bytes[offset++]!;
              controller.enqueue(shared);
            },
          },
          { highWaterMark: 0 },
        ),
      );
      expect(await readTextWithLimit(response, bytes.length, new AbortController().signal)).toBe(
        text,
      );
    },
  );

  it('decodes multibyte characters split across single-byte chunks', async () => {
    const text = 'é€😀';
    expect(new TextEncoder().encode(text).byteLength).toBe(9);
    expect(
      await readTextWithLimit(
        fragmentedResponse(text, () => {}),
        9,
        new AbortController().signal,
      ),
    ).toBe(text);
  });

  it('accepts an exact fragmented limit and cancels one byte over it', async () => {
    let cancelled = false;
    const signal = new AbortController().signal;
    expect(
      await readTextWithLimit(
        fragmentedResponse('  {}', () => {}),
        4,
        signal,
      ),
    ).toBe('  {}');
    await expect(
      readTextWithLimit(
        fragmentedResponse('   {}', () => {
          cancelled = true;
        }),
        4,
        signal,
      ),
    ).rejects.toMatchObject({ _tag: 'UpstreamBodyTooLarge', maxBytes: 4 });
    expect(cancelled).toBe(true);
  });
});

describe('BoundedTextBuffer', () => {
  const MiB = 1024 * 1024;

  it('coalesces half a MiB of single-byte appends into a bounded number of capped buffers', () => {
    const text = ' '.repeat(512 * 1024) + '{}';
    const { buffer, capacities } = recordedBuffer(MiB);
    // One assertion for all appends: half a million of them can take longer than the test may.
    let refused = 0;
    for (const byte of new TextEncoder().encode(text)) {
      if (!buffer.append(Uint8Array.of(byte))) {
        refused += 1;
      }
    }

    expect(refused).toBe(0);
    expect(buffer.text()).toBe(text);
    expect(capacities.length).toBeGreaterThan(0);
    expect(capacities.length).toBeLessThanOrEqual(12);
    expect(Math.max(...capacities)).toBeLessThanOrEqual(MiB);
    expect(capacities.reduce((sum, capacity) => sum + capacity, 0)).toBeLessThan(MiB * 3);
  });

  it('allocates nothing for empty chunks', () => {
    const { buffer, capacities } = recordedBuffer(MiB);
    for (let index = 0; index < 1024; index++) {
      expect(buffer.append(new Uint8Array(0))).toBe(true);
    }

    expect(buffer.text()).toBe('');
    expect(capacities).toEqual([]);
  });

  it('sizes the first allocation from a declared length within the budget', () => {
    const { buffer, capacities } = recordedBuffer(4 * 1024, 3000);
    expect(buffer.append(new Uint8Array(3000))).toBe(true);
    expect(capacities).toEqual([3000]);
  });

  it.each([
    ['absent', undefined],
    ['zero', 0],
    ['fractional', 1500.5],
    ['over the budget', 4 * 1024 + 1],
    ['not a number', Number.NaN],
  ])('ignores a declared length that is %s', (_label, expectedBytes) => {
    const { buffer, capacities } = recordedBuffer(4 * 1024, expectedBytes);
    expect(buffer.append(new Uint8Array(10))).toBe(true);
    expect(capacities).toEqual([1024]);
  });

  it('still grows past a declared length that is too short and refuses the budget plus one', () => {
    const { buffer, capacities } = recordedBuffer(4 * 1024, 100);
    expect(buffer.append(new Uint8Array(100).fill(0x61))).toBe(true);
    expect(buffer.append(new Uint8Array(4 * 1024 - 100).fill(0x62))).toBe(true);
    expect(buffer.append(new Uint8Array(1))).toBe(false);
    expect(buffer.text()).toBe('a'.repeat(100) + 'b'.repeat(4 * 1024 - 100));
    expect(capacities).toEqual([100, 4 * 1024]);
  });

  it('caps first allocation to 64 KiB even when untrusted Content-Length declares 16 MiB', () => {
    const { buffer, capacities } = recordedBuffer(UPSTREAM_METADATA_MAX_BYTES, 16 * MiB);
    expect(buffer.append(Uint8Array.of(0x61))).toBe(true);
    expect(capacities).toEqual([64 * 1024]);
    expect(buffer.text()).toBe('a');
  });

  it('rejects deeply nested and container-flood JSON before parsing', () => {
    const deep = `{"a":${'['.repeat(80)}${']'.repeat(80)}}`;
    expect(parseJsonObject(deep)).toBeNull();

    const customBounded = parseJsonObject('{"a":[1,2,3],"b":[4,5,6]}', {
      maxDepth: 10,
      maxContainers: 2,
      maxValues: 100,
    });
    expect(customBounded).toBeNull();
    expect(parseJsonObject('{"ok":true}')).toEqual({ ok: true });
  });
});

describe('declared body length', () => {
  const MiB = 1024 * 1024;
  const CHUNK_BYTES = 64 * 1024;

  /**
   * A 200 response of `bodyBytes` ASCII bytes in 64 KiB chunks, labelled with `declared`.
   */
  function labelled(bodyBytes: number, declared: number): Response {
    const chunk = new Uint8Array(CHUNK_BYTES).fill(0x78);
    let sent = 0;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent === bodyBytes) {
            controller.close();
            return;
          }

          const size = Math.min(CHUNK_BYTES, bodyBytes - sent);
          sent += size;
          controller.enqueue(chunk.slice(0, size));
        },
      }),
      { headers: { 'Content-Length': String(declared) } },
    );
  }

  it(
    'streams a 15 MiB packument incrementally without pre-allocating a full raw byte copy',
    { timeout: 30_000 },
    async () => {
      const capacities: Array<number> = [];
      const text = await readTextWithLimit(
        labelled(15 * MiB, 15 * MiB),
        UPSTREAM_METADATA_MAX_BYTES,
        new AbortController().signal,
        (capacity) => {
          capacities.push(capacity);
          return new Uint8Array(capacity);
        },
      );
      expect(text.length).toBe(15 * MiB);
      expect(capacities.every((capacity) => capacity <= 64 * 1024)).toBe(true);
    },
  );

  // Cancellation on overflow is pinned by the unlabelled specs above: workerd does not forward
  // `cancel` to a JS source behind a `Content-Length`-labelled `Response`.
  it('refuses a body longer than its declared length once it crosses the limit', async () => {
    const capacities: Array<number> = [];
    await expect(
      readTextWithLimit(
        labelled(4 * CHUNK_BYTES, CHUNK_BYTES),
        3 * CHUNK_BYTES,
        new AbortController().signal,
        (capacity) => {
          capacities.push(capacity);
          return new Uint8Array(capacity);
        },
      ),
    ).rejects.toMatchObject({ _tag: 'UpstreamBodyTooLarge', maxBytes: 3 * CHUNK_BYTES });
    expect(capacities.every((capacity) => capacity <= 64 * 1024)).toBe(true);
  });
});
