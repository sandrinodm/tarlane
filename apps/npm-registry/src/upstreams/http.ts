import type { DnsLookupError, UnsafeUrlError } from '@tarlane/net/effect';

import { fetchPublicUrl, PublicDns, PublicFetchError } from '@tarlane/net/effect';
import { Cause, Context, Duration, Effect, Layer, Predicate, Schema } from 'effect';

import type { UpstreamRegistry } from './config.ts';

export { isWithinJsonBounds, parseJsonObject } from './json-bounds.ts';

/**
 * Raised when an upstream registry request fails before producing a response, including DNS safety
 * rejections and timeouts.
 */
export class UpstreamError extends Schema.TaggedError<UpstreamError>()('UpstreamError', {
  /**
   * Origin of the URL that was requested. Never the path or query: hook endpoints and upstream URLs
   * can carry credentials there.
   */
  origin: Schema.String,

  /**
   * Underlying fetch, safety, or timeout failure.
   */
  cause: Schema.Defect(),
}) {}

/**
 * Upstream response whose body was read within the request timeout.
 */
export type UpstreamTextResponse = {
  /**
   * Upstream response; its body has already been consumed or cancelled, so only the status and
   * headers are meaningful.
   */
  response: Response;

  /**
   * Body text of a 2xx response, or null for any other status.
   */
  text: string | null;
};

/**
 * Largest full packument metadata document read into memory, bounded below the Workers isolate
 * memory ceiling alongside incremental UTF-8 decoding and bounded JSON parsing.
 */
export const UPSTREAM_METADATA_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Largest single-version manifest read into memory (direct version lookup and tarball digest
 * verification).
 */
export const UPSTREAM_VERSION_MANIFEST_MAX_BYTES = 512 * 1024;

/**
 * Largest small document (registry signing keys, attestation bundles, advisories) read into memory.
 */
export const UPSTREAM_SMALL_DOCUMENT_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Largest OIDC discovery or JWKS document read into memory. It has its own budget: provider key
 * sets are tiny, and a provider is a different trust boundary from a configured upstream registry.
 */
export const OIDC_DOCUMENT_MAX_BYTES = 1024 * 1024;

/**
 * An upstream body was bigger than the budget of the call that read it.
 */
export class UpstreamBodyTooLarge extends Schema.TaggedError<UpstreamBodyTooLarge>()(
  'UpstreamBodyTooLarge',
  {
    /**
     * The budget that was crossed, in bytes.
     */
    maxBytes: Schema.Number,
  },
) {}

/**
 * Outbound HTTP client for upstream npm registries.
 *
 * Every request goes through the SSRF-guarded public fetch so a configured upstream can never reach
 * private network addresses.
 */
export class UpstreamHttp extends Context.Service<
  UpstreamHttp,
  {
    /**
     * Fetches a public HTTPS URL, aborting the request when the timeout elapses before response
     * headers arrive. The body is left unread so it can be streamed without a deadline (tarballs).
     */
    readonly fetch: (
      url: URL,
      init: RequestInit,
      timeoutMs: number,
    ) => Effect.Effect<Response, UpstreamError>;

    /**
     * Fetches a public HTTPS URL and reads a 2xx body as text, all within one timeout. Non-2xx
     * bodies are cancelled unread. A body over `maxBytes` (declared or streamed) is cancelled and
     * fails the call.
     */
    readonly fetchText: (
      url: URL,
      init: RequestInit,
      timeoutMs: number,
      maxBytes?: number,
    ) => Effect.Effect<UpstreamTextResponse, UpstreamError>;
  }
>()('@tarlane/npm-registry/UpstreamHttp') {
  /**
   * Live implementation backed by the guarded `fetchPublicUrl`. Needs a `PublicDns` resolver, which
   * it captures once so the service itself has no requirements.
   */
  static readonly layer: Layer.Layer<UpstreamHttp, never, PublicDns> = Layer.effect(
    UpstreamHttp,
    Effect.gen(function* () {
      const dns = yield* PublicDns;

      return makeUpstreamHttp((url, init) =>
        fetchPublicUrl(url, init).pipe(Effect.provideService(PublicDns, dns)),
      );
    }),
  );

  /**
   * Test implementation that answers every request from `respond` instead of the network, with the
   * same timeout and body-reading rules as the live one. Nothing is resolved or checked against the
   * SSRF guard, so specs that exercise the guard use the live layer with `PublicDns.layerStatic`.
   *
   * A throwing or rejecting `respond` behaves like a failed connection.
   */
  static layerTest(
    respond: (url: URL, init: RequestInit) => Response | Promise<Response>,
  ): Layer.Layer<UpstreamHttp> {
    return Layer.succeed(
      UpstreamHttp,
      makeUpstreamHttp((url, init) =>
        Effect.tryPromise({
          try: async () => respond(url, init),
          catch: (cause) => new PublicFetchError({ origin: url.origin, cause }),
        }),
      ),
    );
  }
}

/**
 * How an upstream request is sent: the guarded public fetch in production, a canned answer in
 * tests. Failures are the public fetch's failures.
 */
type SendUpstreamRequest = (
  url: URL,
  init: RequestInit,
) => Effect.Effect<Response, UnsafeUrlError | DnsLookupError | PublicFetchError>;

/**
 * Builds the service around a request sender, so the live and test layers share one set of timeout
 * and body-reading rules.
 */
function makeUpstreamHttp(send: SendUpstreamRequest): UpstreamHttp['Service'] {
  return UpstreamHttp.of({
    fetch: (url, init, timeoutMs) => timedUpstreamCall(url, timeoutMs, send(url, init)),
    fetchText: (url, init, timeoutMs, maxBytes = UPSTREAM_METADATA_MAX_BYTES) =>
      timedUpstreamCall(
        url,
        timeoutMs,
        // The scope-managed signal also aborts the body read when the timeout interrupts it.
        Effect.scoped(
          Effect.gen(function* () {
            const signal = yield* Effect.abortSignal;
            const response = yield* send(url, { ...init, signal });
            if (!response.ok) {
              yield* Effect.promise(() =>
                (response.body?.cancel() ?? Promise.resolve()).catch(() => undefined),
              );
              return { response, text: null };
            }

            const text = yield* Effect.tryPromise({
              try: () => readTextWithLimit(response, maxBytes, signal),
              catch: (cause) => new PublicFetchError({ origin: url.origin, cause }),
            });
            return { response, text };
          }),
        ),
      ),
  });
}

/**
 * First allocation, in bytes, when no usable declared length is known.
 */
const INITIAL_BODY_CAPACITY_BYTES = 1024;

/**
 * Ceiling on both the initial allocation hinted by an untrusted `Content-Length` header and the
 * reusable UTF-8 byte staging buffer before incremental decoding flushes it into strings.
 */
const MAX_STAGING_CAPACITY_BYTES = 64 * 1024;

/**
 * Factor by which the staging buffer grows when a small chunk does not fit.
 */
const BODY_GROWTH_FACTOR = 2;

/**
 * How many `cause` links of an upstream error are inspected for a body-size failure.
 */
const MAX_CAUSE_CHAIN_DEPTH = 5;

/**
 * Matches the query string or fragment that follows an upstream path.
 */
const QUERY_OR_FRAGMENT_PATTERN = /[?#]/;

/**
 * Options of a {@link BoundedTextBuffer}.
 */
export interface BoundedTextBufferOptions {
  /**
   * The declared body length. A positive integer within the byte budget sizes the first allocation;
   * it is only a hint, so a longer body still grows and still overflows at the budget.
   */
  readonly expectedBytes?: number | undefined;

  /**
   * Observes backing-buffer growth; must return the requested capacity.
   */
  readonly allocate?: ((capacityBytes: number) => Uint8Array) | undefined;
}

/**
 * Decodes a bounded UTF-8 byte stream incrementally without retaining a full raw byte copy
 * alongside the decoded string.
 *
 * Small chunks are coalesced into a reusable staging buffer capped at
 * {@link MAX_STAGING_CAPACITY_BYTES} (also capping any untrusted `Content-Length` pre-allocation),
 * then flushed through a streaming `TextDecoder` so multi-byte UTF-8 sequences split across chunks
 * decode cleanly without double-buffering multi-megabyte bodies.
 */
export class BoundedTextBuffer {
  /**
   * Reusable staging buffer for small chunks; only the first `staged` bytes are live.
   */
  private bytes: Uint8Array = new Uint8Array(0);

  /**
   * Live bytes currently waiting in `bytes`.
   */
  private staged = 0;

  /**
   * Total bytes accepted across the whole stream.
   */
  private total = 0;

  /**
   * Streaming UTF-8 decoder that carries incomplete code points across chunk boundaries.
   */
  private readonly decoder = new TextDecoder();

  /**
   * Incrementally decoded string chunks.
   */
  private readonly parts: Array<string> = [];

  /**
   * Cached result once `text()` has finalized the stream.
   */
  private finalized: string | null = null;

  /**
   * Size of the first staging allocation, capped against untrusted `Content-Length` amplification.
   */
  private readonly firstCapacity: number;

  /**
   * Ceiling on the reusable staging buffer.
   */
  private readonly stagingLimit: number;

  /**
   * Allocates a staging buffer of the requested capacity.
   */
  private readonly allocate: (capacityBytes: number) => Uint8Array;

  /**
   * Maximum bytes accepted by this reader.
   */
  private readonly maxBytes: number;

  constructor(maxBytes: number, options: BoundedTextBufferOptions = {}) {
    this.maxBytes = maxBytes;
    this.stagingLimit = Math.min(maxBytes, MAX_STAGING_CAPACITY_BYTES);
    const expected = options.expectedBytes;
    const isUsableLength =
      expected !== undefined &&
      Number.isSafeInteger(expected) &&
      expected > 0 &&
      expected <= maxBytes;
    this.firstCapacity = Math.min(
      this.stagingLimit,
      isUsableLength ? expected : INITIAL_BODY_CAPACITY_BYTES,
    );
    this.allocate = options.allocate ?? ((capacityBytes) => new Uint8Array(capacityBytes));
  }

  /**
   * Accepts a chunk into the bounded UTF-8 decoder, or returns false without modifying state if it
   * would exceed the byte budget.
   */
  append(chunk: Uint8Array): boolean {
    if (chunk.byteLength === 0) {
      return true;
    }

    const total = this.total + chunk.byteLength;
    if (total > this.maxBytes) {
      return false;
    }

    this.total = total;
    if (chunk.byteLength >= this.stagingLimit) {
      this.flushStaged();
      this.pushDecoded(this.decoder.decode(chunk, { stream: true }));
      return true;
    }

    if (this.staged + chunk.byteLength > this.bytes.byteLength) {
      if (this.bytes.byteLength < this.stagingLimit) {
        const floor =
          this.bytes.byteLength === 0 ? this.firstCapacity : INITIAL_BODY_CAPACITY_BYTES;
        const needed = this.staged + chunk.byteLength;
        const capacity = Math.min(
          this.stagingLimit,
          Math.max(needed, this.bytes.byteLength * BODY_GROWTH_FACTOR, floor),
        );
        const grown = this.allocate(capacity);
        grown.set(this.bytes.subarray(0, this.staged));
        this.bytes = grown;
      } else {
        this.flushStaged();
      }
    }

    this.bytes.set(chunk, this.staged);
    this.staged += chunk.byteLength;
    return true;
  }

  /**
   * Flushes any buffered bytes and returns the decoded string, releasing the staging buffer.
   */
  text(): string {
    if (this.finalized !== null) {
      return this.finalized;
    }

    this.flushStaged();
    this.pushDecoded(this.decoder.decode());
    this.bytes = new Uint8Array(0);
    this.finalized = this.parts.length === 1 ? (this.parts[0] ?? '') : this.parts.join('');
    this.parts.length = 0;
    return this.finalized;
  }

  /**
   * Decodes any staged bytes into string output and rewinds the staging buffer for reuse.
   */
  private flushStaged(): void {
    if (this.staged === 0) {
      return;
    }

    this.pushDecoded(this.decoder.decode(this.bytes.subarray(0, this.staged), { stream: true }));
    this.staged = 0;
  }

  /**
   * Appends a non-empty decoded string segment.
   */
  private pushDecoded(segment: string): void {
    if (segment.length > 0) {
      this.parts.push(segment);
    }
  }
}

/**
 * Reads a response body as UTF-8 text, cancelling it as soon as it crosses `maxBytes`.
 *
 * A declared `Content-Length` over the limit is refused without reading; a streamed body is counted
 * chunk by chunk, so an oversized (or unlabelled) body is never buffered in full. Incoming chunks
 * are copied into one growable buffer, sized up front from a declared length within the limit;
 * `allocate` observes backing-buffer growth without retaining input chunks.
 */
export async function readTextWithLimit(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
  allocate?: (capacityBytes: number) => Uint8Array,
): Promise<string> {
  const declared = Number(response.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new UpstreamBodyTooLarge({ maxBytes });
  }

  const stream = response.body;
  if (stream === null) {
    return '';
  }

  if (signal.aborted) {
    await stream.cancel().catch(() => undefined);
    throw new Error('upstream body read aborted', { cause: signal.reason });
  }

  const body = new BoundedTextBuffer(maxBytes, { expectedBytes: declared, allocate });
  const sink = new WritableStream<unknown>({
    write(value) {
      // An aborted read fails instead of returning the bytes read so far as if they were the
      // whole body.
      if (signal.aborted) {
        throw new Error('upstream body read aborted', { cause: signal.reason });
      }

      if (!ArrayBuffer.isView(value)) {
        return;
      }

      const chunk = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      if (!body.append(chunk)) {
        throw new UpstreamBodyTooLarge({ maxBytes });
      }
    },
    close() {
      if (signal.aborted) {
        throw new Error('upstream body read aborted', { cause: signal.reason });
      }
    },
  });
  await stream.pipeTo(sink);
  return body.text();
}

/**
 * Runs one upstream call under a deadline; interruption on timeout aborts the request in flight,
 * and any body read in progress.
 */
function timedUpstreamCall<A>(
  url: URL,
  timeoutMs: number,
  call: Effect.Effect<A, UnsafeUrlError | DnsLookupError | PublicFetchError>,
): Effect.Effect<A, UpstreamError> {
  return call.pipe(
    Effect.mapError((cause) => new UpstreamError({ origin: url.origin, cause })),
    Effect.timeoutOrElse({
      duration: Duration.millis(timeoutMs),
      orElse: () =>
        Effect.fail(
          new UpstreamError({ origin: url.origin, cause: new Error('upstream request timed out') }),
        ),
    }),
    // Origin only: paths and queries of hook endpoints can hold credentials.
    Effect.withSpan('UpstreamHttp.fetch', { attributes: { origin: url.origin } }),
  );
}

/**
 * Fetches one path from an upstream registry without registry credentials.
 *
 * Only the response headers are bounded by the upstream timeout; use {@link fetchUpstreamText} for
 * bodies that are read into memory. Transport failures, unsafe targets, and timeouts are reported
 * as a synthetic 502 so callers apply the registry's `onError` fallback uniformly.
 */
export const fetchUpstream = Effect.fnUntraced(function* (
  upstream: UpstreamRegistry,
  path: string,
  headers: Headers,
  init: Pick<RequestInit, 'method' | 'body'> = {},
) {
  const http = yield* UpstreamHttp;
  return yield* http
    .fetch(new URL(path, upstream.url), { ...init, headers }, upstream.requestTimeoutMs)
    .pipe(
      Effect.tapError(logUpstreamFailure(upstream)),
      Effect.catchTag('UpstreamError', () => Effect.succeed(new Response(null, { status: 502 }))),
    );
});

/**
 * Fetches one path from an upstream registry and reads a 2xx body as text within the upstream
 * timeout.
 *
 * Transport failures, unsafe targets, body stream errors, and timeouts are reported as a synthetic
 * 502 without a body.
 */
export const fetchUpstreamText = Effect.fnUntraced(function* (
  upstream: UpstreamRegistry,
  path: string,
  headers: Headers,
  ...options: [init?: Pick<RequestInit, 'method' | 'body'>, maxBytes?: number]
) {
  const [init = {}, maxBytes = UPSTREAM_METADATA_MAX_BYTES] = options;
  const http = yield* UpstreamHttp;
  return yield* http
    .fetchText(
      new URL(path, upstream.url),
      { ...init, headers },
      upstream.requestTimeoutMs,
      maxBytes,
    )
    .pipe(
      Effect.tapError((error) => {
        const budget = bodyTooLargeBudget(error);
        return budget === null
          ? logUpstreamFailure(upstream)(error)
          : logBodyTooLarge(upstream, path, budget);
      }),
      Effect.catchTag('UpstreamError', () =>
        Effect.succeed<UpstreamTextResponse>({
          response: new Response(null, { status: 502 }),
          text: null,
        }),
      ),
    );
});

/**
 * Logs why an upstream request turned into a synthetic 502, so transport failures and timeouts stay
 * distinguishable from real upstream 5xx answers.
 */
function logUpstreamFailure(
  upstream: UpstreamRegistry,
): (error: UpstreamError) => Effect.Effect<void> {
  return (error) =>
    Effect.logWarning('upstream registry request failed', Cause.fail(error)).pipe(
      Effect.annotateLogs({ event: 'npm.upstream.request_failed', upstreamId: upstream.id }),
    );
}

/**
 * Runtime guard for {@link UpstreamBodyTooLarge} errors.
 */
const isUpstreamBodyTooLarge = Schema.is(UpstreamBodyTooLarge);

/**
 * The budget an upstream body crossed, when that is why the call failed; null for any other
 * failure.
 */
function bodyTooLargeBudget(error: UpstreamError): number | null {
  let current: unknown = error.cause;
  for (let depth = 0; depth < MAX_CAUSE_CHAIN_DEPTH && Predicate.isObject(current); depth += 1) {
    if (isUpstreamBodyTooLarge(current)) {
      return current.maxBytes;
    }

    current = Predicate.hasProperty(current, 'cause') ? current.cause : undefined;
  }

  return null;
}

/**
 * Logs an upstream body refused for its size, with the upstream id and the requested package path.
 * The path is relative to the upstream: the upstream URL itself is never logged, because its path
 * may hold credentials, and neither is the query.
 */
function logBodyTooLarge(
  upstream: UpstreamRegistry,
  path: string,
  maxBytes: number,
): Effect.Effect<void> {
  return Effect.logWarning('upstream response body is over the size limit').pipe(
    Effect.annotateLogs({
      event: 'npm.upstream.body_too_large',
      upstreamId: upstream.id,
      packagePath: path.split(QUERY_OR_FRAGMENT_PATTERN, 1)[0] ?? '',
      maxBytes,
    }),
  );
}
