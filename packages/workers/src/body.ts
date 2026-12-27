import { Effect, Schema } from 'effect';

/**
 * Raised when a request body is larger than the accepted maximum, whether the size was declared up
 * front or discovered while streaming.
 */
export class BodyTooLarge extends Schema.TaggedError<BodyTooLarge>()('BodyTooLarge', {
  /**
   * Limit that was crossed, in bytes.
   */
  maxBytes: Schema.Number,
}) {}

/**
 * Raised when the body stream fails or cannot be decoded.
 */
export class BodyUnreadable extends Schema.TaggedError<BodyUnreadable>()('BodyUnreadable', {
  /**
   * Underlying stream or decoder failure.
   */
  cause: Schema.Defect(),
}) {}

/**
 * Options that keep the small differences between the registries' body readers explicit instead of
 * normalising them.
 */
export type ReadBodyOptions = {
  /**
   * Decode `Content-Encoding: gzip` bodies; the limit applies to both compressed and decoded bytes.
   * Default false.
   */
  readonly gunzip?: boolean;

  /**
   * How `Content-Length` is parsed. `'integer'` is `parseInt` plus a finite check; `'number'` is
   * `Number()`. Default `'integer'`.
   */
  readonly declaredLength?: 'integer' | 'number';

  /**
   * Cancel the unread body when the declared length is over the limit. Default false.
   */
  readonly cancelOnDeclaredOverflow?: boolean;
};

/**
 * Checks whether a request declares a body larger than the accepted maximum.
 *
 * Routes can call this before reading the stream to reject obviously oversized payloads without
 * buffering anything.
 */
export function contentLengthExceeds(
  request: Request,
  maxBytes: number,
  mode: 'integer' | 'number' = 'integer',
): boolean {
  const raw = request.headers.get('Content-Length');
  if (raw === null) {
    return false;
  }

  if (mode === 'number') {
    return Number(raw) > maxBytes;
  }

  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > maxBytes;
}

/**
 * Reads the request body into memory, failing as soon as it crosses `maxBytes`.
 *
 * A declared `Content-Length` over the limit is rejected without reading. Streamed bodies are
 * cancelled the moment the running total crosses the limit, so an oversized body is never buffered
 * in full, and the stream is cancelled if the fiber is interrupted.
 */
export const readBodyBytes: (
  request: Request,
  maxBytes: number,
  options?: ReadBodyOptions,
) => Effect.Effect<Uint8Array, BodyTooLarge | BodyUnreadable> = Effect.fnUntraced(function* (
  request: Request,
  maxBytes: number,
  options: ReadBodyOptions = {},
): Effect.fn.Return<Uint8Array, BodyTooLarge | BodyUnreadable> {
  if (contentLengthExceeds(request, maxBytes, options.declaredLength)) {
    if (options.cancelOnDeclaredOverflow === true) {
      yield* Effect.promise(() => cancelQuietly(request.body));
    }

    return yield* new BodyTooLarge({ maxBytes });
  }

  const streamState = { compressedOverflow: false };
  const reader = readableBody(request, maxBytes, options, streamState)?.getReader();
  if (reader === undefined) {
    return new Uint8Array();
  }

  const chunks: Array<Uint8Array> = [];
  let total = 0;
  const readAll = Effect.gen(function* () {
    for (;;) {
      const next = yield* Effect.tryPromise({
        try: () => reader.read(),
        catch: (cause) =>
          streamState.compressedOverflow
            ? new BodyTooLarge({ maxBytes })
            : new BodyUnreadable({ cause }),
      });
      if (next.done) {
        if (streamState.compressedOverflow) {
          return yield* new BodyTooLarge({ maxBytes });
        }

        return concatChunks(chunks, total);
      }

      const chunk: unknown = next.value;
      if (!ArrayBuffer.isView(chunk)) {
        yield* Effect.promise(() => cancelQuietly(reader));
        return yield* new BodyUnreadable({ cause: new TypeError('Expected binary stream chunk') });
      }

      const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      total += bytes.byteLength;
      if (total > maxBytes) {
        yield* Effect.promise(() => cancelQuietly(reader));
        return yield* new BodyTooLarge({ maxBytes });
      }

      chunks.push(bytes);
    }
  });
  return yield* readAll.pipe(Effect.onInterrupt(() => Effect.promise(() => cancelQuietly(reader))));
});

/**
 * Reads the request body like `readBodyBytes` and decodes it as UTF-8.
 *
 * Decoding is not fatal: invalid sequences become replacement characters.
 */
export const readBodyText = (
  request: Request,
  maxBytes: number,
  options?: ReadBodyOptions,
): Effect.Effect<string, BodyTooLarge | BodyUnreadable> =>
  Effect.map(readBodyBytes(request, maxBytes, options), (bytes) => new TextDecoder().decode(bytes));

/**
 * Cancels a stream or reader, ignoring failures: the caller is already giving up on the body.
 */
async function cancelQuietly(
  target: Pick<ReadableStream | ReadableStreamDefaultReader, 'cancel'> | null | undefined,
) {
  await target?.cancel().catch(() => undefined);
}

/**
 * The stream to read: when the caller opted into gzip decoding and the request declares gzip, the
 * raw body is bounded at `maxBytes` before piping through a gzip decoder so a low-output compressed
 * stream cannot bypass the cap; otherwise returns the raw body.
 */
function readableBody(
  request: Request,
  maxBytes: number,
  options: ReadBodyOptions,
  state: { compressedOverflow: boolean },
) {
  if (
    options.gunzip === true &&
    request.headers.get('Content-Encoding')?.toLowerCase() === 'gzip'
  ) {
    if (request.body === null) {
      return null;
    }

    let compressedTotal = 0;
    const limiter = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
      transform(chunk, controller) {
        if (!ArrayBuffer.isView(chunk)) {
          controller.error(new TypeError('Expected binary stream chunk'));
          return;
        }

        compressedTotal += chunk.byteLength;
        if (compressedTotal > maxBytes) {
          state.compressedOverflow = true;
          controller.error(new BodyTooLarge({ maxBytes }));
          return;
        }

        controller.enqueue(chunk);
      },
    });
    return request.body.pipeThrough(limiter).pipeThrough(new DecompressionStream('gzip'));
  }

  return request.body;
}

/**
 * Joins the chunks read from a body into one buffer of `total` bytes, returning a single
 * exact-sized chunk without copying.
 */
function concatChunks(chunks: Array<Uint8Array>, total: number): Uint8Array {
  if (chunks.length === 0) {
    return new Uint8Array();
  }

  if (chunks.length === 1) {
    const only = chunks[0];
    if (only !== undefined && only.byteOffset === 0 && only.byteLength === only.buffer.byteLength) {
      return only;
    }
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  chunks.length = 0;
  return bytes;
}
