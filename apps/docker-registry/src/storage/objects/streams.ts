import type { DigestAlgorithm } from '@tarlane/oci';
import type { Scope } from 'effect';

import { toHex } from '@tarlane/crypto';
import { webCryptoDigestName } from '@tarlane/oci';
import { StorageError } from '@tarlane/storage';
import { Effect, Exit } from 'effect';

/**
 * Digest and size of the bytes that went through a hashed stream.
 */
type StreamDigest = {
  /**
   * Digest in the registry's `<algorithm>:<hex>` form.
   */
  digest: string;

  /**
   * Number of bytes hashed.
   */
  size: number;
};

/**
 * Wraps a body in a Workers `FixedLengthStream`, the form R2 needs to accept a stream of known
 * length without buffering it.
 *
 * One reader moves the source into the fixed-length stream a chunk at a time, waiting for R2's side
 * to take each chunk before reading the next. The pump belongs to the surrounding scope: closing it
 * after a failure or an interruption cancels the source reader, which settles a read that is still
 * waiting on the client, and aborts the writer, which errors the returned stream so a `put` reading
 * it rejects at once. Neither waits on the client: a body that stopped sending mid-way cannot hold
 * the scope open (a native `pipeTo` only lets go once its pending read settles).
 */
export const fixedLengthBody = Effect.fn('Streams.fixedLengthBody')(function* (
  stream: ReadableStream<Uint8Array>,
  size: number,
): Effect.fn.Return<ReadableStream<Uint8Array>, never, Scope.Scope> {
  const fixed = new FixedLengthStream(size);
  const reader = stream.getReader();
  const writer = fixed.writable.getWriter();

  /**
   * Cancels the source and aborts the writer without waiting for either: both rejections are
   * observed here, so none is reported as unhandled.
   */
  const stop = (reason: unknown) => {
    reader.cancel(reason).catch(() => undefined);
    writer.abort(reason).catch(() => undefined);
  };
  yield* Effect.addFinalizer((exit) =>
    Exit.isSuccess(exit)
      ? Effect.void
      : Effect.sync(() => stop(new Error('docker upload body stopped'))),
  );

  /**
   * Reads one chunk from the source and writes it before pulling the next.
   */
  const pumpNext = (): Promise<void> =>
    reader.read().then(({ done, value }) => {
      if (done) {
        return writer.close();
      }

      return writer.write(value).then(pumpNext);
    });

  /**
   * Feeds the fixed-length stream until the source ends. A failing source or a `put` that stopped
   * reading ends the pump and tears both sides down.
   */
  const pump = async () => {
    try {
      await pumpNext();
    } catch (cause) {
      stop(cause);
    }
  };
  void pump();
  return fixed.readable;
});

/**
 * Pipes a stream through a Workers `DigestStream` and reports digest and size. The key only labels
 * storage errors.
 *
 * The pipe is tied to the fiber: interrupting the effect aborts it. The source is left for the
 * caller to cancel (`preventCancel`), since cancelling it from inside an abort is what workerd
 * reports as an unhandled rejection.
 */
export const digestStream = Effect.fn('Streams.digestStream')(function* (
  body: ReadableStream<Uint8Array>,
  algorithm: DigestAlgorithm,
  key: string,
) {
  const hasher = new crypto.DigestStream(webCryptoDigestName(algorithm));
  const hashed = yield* Effect.tryPromise({
    // `hasher.digest` rejects whenever the pipe fails or is aborted, so it is
    // awaited together with the pipe instead of only after it succeeds.
    try: async (signal) => {
      const [, digestBuffer] = await Promise.all([
        body.pipeTo(hasher, { signal, preventCancel: true }),
        hasher.digest,
      ]);
      return digestBuffer;
    },
    catch: (cause) => new StorageError({ operation: 'digest', key, cause }),
  });
  return {
    digest: `${algorithm}:${toHex(hashed)}`,
    size: Number(hasher.bytesWritten),
  } satisfies StreamDigest;
});

/**
 * A body ready for R2 whose bytes are also being hashed.
 */
export type HashedBody = {
  /**
   * Fixed-length stream to hand to R2 `put`. It only moves while {@link HashedBody.pump} runs.
   */
  readable: ReadableStream<Uint8Array>;

  /**
   * Reads the source and feeds both the digest and `readable`, one chunk at a time: the next chunk
   * is read only after the digest accepted the current one and R2's side took it, so the source is
   * never read further ahead than one chunk beyond the slower consumer. Run it next to the `put`
   * that consumes `readable`; it fails when the source fails or the `put` stops reading.
   */
  pump: Effect.Effect<StreamDigest, StorageError>;
};

/**
 * Hashes a body while it streams into R2, without `tee()`.
 *
 * `tee()` lets the faster branch pull the whole source while the slower one queues every chunk, so
 * a stalled R2 write buffered the entire layer. Here a single reader writes each chunk to the
 * `DigestStream` and to the `FixedLengthStream` that R2 reads, and waits for both writes before
 * reading again. Closing the scope (any exit but success) cancels the source and aborts both
 * writers, which also makes a waiting `put` fail instead of hanging.
 */
export const hashedFixedLengthBody = Effect.fn('Streams.hashedFixedLengthBody')(function* (
  source: ReadableStream<Uint8Array>,
  size: number,
  algorithm: DigestAlgorithm,
  key: string,
): Effect.fn.Return<HashedBody, never, Scope.Scope> {
  const fixed = new FixedLengthStream(size);
  const hasher = new crypto.DigestStream(webCryptoDigestName(algorithm));
  // `hasher.digest` rejects whenever the hasher is aborted; the pump reports
  // that failure itself, so the promise is only observed here.
  hasher.digest.catch(() => undefined);
  const reader = source.getReader();
  const hashWriter = hasher.getWriter();
  const bodyWriter = fixed.writable.getWriter();

  /**
   * Cancels the source and aborts both writers.
   */
  const stop = (reason: unknown) =>
    Promise.all([
      reader.cancel(reason).catch(() => undefined),
      hashWriter.abort(reason).catch(() => undefined),
      bodyWriter.abort(reason).catch(() => undefined),
    ]);
  yield* Effect.addFinalizer((exit) =>
    Exit.isSuccess(exit)
      ? Effect.void
      : Effect.promise(() => stop(new Error('docker blob commit stopped'))),
  );

  /**
   * Reads one chunk and waits until both consumers accept it before reading the next.
   */
  const pumpNext = (): Promise<void> =>
    reader.read().then(({ done, value }) => {
      if (done) {
        return Promise.all([hashWriter.close(), bodyWriter.close()]).then(() => undefined);
      }

      return Promise.all([hashWriter.write(value), bodyWriter.write(value)]).then(pumpNext);
    });

  const pump = Effect.tryPromise({
    try: async (signal) => {
      /**
       * Stops everything when the effect is interrupted.
       */
      const aborted = () => stop(signal.reason ?? new Error('docker blob commit interrupted'));
      signal.addEventListener('abort', () => void aborted(), { once: true });
      try {
        await pumpNext();
        const hashed = await hasher.digest;
        return {
          digest: `${algorithm}:${toHex(hashed)}`,
          size: Number(hasher.bytesWritten),
        } satisfies StreamDigest;
      } catch (cause) {
        await stop(cause);
        throw cause;
      }
    },
    catch: (cause) => new StorageError({ operation: 'digest', key, cause }),
  });
  return { readable: fixed.readable, pump } satisfies HashedBody;
});

/**
 * Cancels a stream, ignoring failures: a stream that is locked or already closed has nothing left
 * to cancel, and the caller is giving up on it anyway.
 */
export function cancelQuietly(stream: ReadableStream<Uint8Array>): Effect.Effect<void> {
  return Effect.promise(() =>
    Promise.resolve()
      .then(() => stream.cancel())
      .catch(() => undefined),
  );
}
