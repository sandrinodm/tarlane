import { TarballTooLarge } from './errors.ts';

/**
 * Throws a RangeError unless `maxBytes` is a nonnegative safe integer.
 */
export function assertDecompressionLimit(maxBytes: number): void {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError('decompression limit must be a nonnegative safe integer');
  }
}

/**
 * Repeats an async step until it returns false using an async iterator so no Promise chain
 * accumulates across iterations.
 */
export async function runWhileAsync(step: () => Promise<boolean>): Promise<void> {
  const steps: AsyncIterable<boolean> = {
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<boolean>> {
          const keepGoing = await step();
          return keepGoing ? { value: true, done: false } : { value: undefined, done: true };
        },
      };
    },
  };
  for await (const keepGoing of steps) {
    if (!keepGoing) {
      return;
    }
  }
}

/**
 * Reads an exact byte count in slices and charges each new decompressed chunk to the expanded
 * budget, including bytes skipped after the last tar entry.
 */
export class TarReader {
  /**
   * Currently buffered decompressed chunk.
   */
  private chunk: Uint8Array = new Uint8Array();

  /**
   * Bytes already consumed from the current chunk.
   */
  private offset = 0;

  /**
   * Expanded bytes received, including the unread portion of the current chunk.
   */
  private total = 0;

  /**
   * Stream of decompressed tar entries.
   */
  private readonly source: ReadableStreamDefaultReader<Uint8Array>;

  /**
   * Maximum bytes accepted by this reader.
   */
  private readonly maxBytes: number;

  constructor(source: ReadableStreamDefaultReader<Uint8Array>, maxBytes: number) {
    this.source = source;
    this.maxBytes = maxBytes;
  }

  /**
   * Returns the maximum remaining expanded bytes, including currently unread bytes.
   */
  get remainingBudget(): number {
    return this.maxBytes - this.total + this.chunk.byteLength - this.offset;
  }

  /**
   * Reads or skips an exact byte count iteratively without retaining a Promise chain, returning
   * false if the archive ends early.
   */
  async consume(bytes: number, accept?: (piece: Uint8Array) => void): Promise<boolean> {
    let remaining = bytes - this.drainBuffered(bytes, accept);
    if (remaining <= 0) {
      return true;
    }

    let endedEarly = false;
    await runWhileAsync(async () => {
      if (remaining <= 0) {
        return false;
      }

      const { done, value } = await this.source.read();
      if (done) {
        endedEarly = true;
        return false;
      }

      if (value.byteLength > this.maxBytes - this.total) {
        throw new TarballTooLarge({
          maxBytes: this.maxBytes,
          message: `unpacked tarball exceeds maximum size of ${this.maxBytes} bytes`,
        });
      }

      this.total += value.byteLength;
      this.chunk = value;
      this.offset = 0;
      remaining -= this.drainBuffered(remaining, accept);
      return remaining > 0;
    });

    return !endedEarly;
  }

  /**
   * Reads an exact byte count into `target` starting at offset 0 and returns false on early EOF.
   */
  async readInto(target: Uint8Array): Promise<boolean> {
    let writeOffset = 0;
    return this.consume(target.byteLength, (piece) => {
      target.set(piece, writeOffset);
      writeOffset += piece.byteLength;
    });
  }

  /**
   * Delivers up to `remaining` bytes from the currently buffered chunk and returns how many bytes
   * were consumed.
   */
  private drainBuffered(remaining: number, accept?: (piece: Uint8Array) => void): number {
    const available = this.chunk.byteLength - this.offset;
    if (available <= 0 || remaining <= 0) {
      return 0;
    }

    const length = Math.min(remaining, available);
    accept?.(this.chunk.subarray(this.offset, this.offset + length));
    this.offset += length;
    return length;
  }
}

/**
 * Unpacks a gzip stream for `read`, then reads the rest of it so that the expanded-size budget and
 * the gzip trailer are always checked. The source is cancelled before this settles.
 */
export async function withTarReader(
  gzip: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal | undefined,
  read: (tar: TarReader) => Promise<void>,
): Promise<void> {
  const decompression = new DecompressionStream('gzip');
  const source: ReadableStream<unknown> = gzip;
  const piped = source
    .pipeTo(decompression.writable, signal === undefined ? {} : { signal })
    // The reader below reports a failure of the source or of the decompression.
    .catch(() => undefined);
  const readable: ReadableStream<Uint8Array> = decompression.readable;
  const reader = readable.getReader();
  const tar = new TarReader(reader, maxBytes);
  try {
    await read(tar);
    await tar.consume(Infinity);
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
    // Cancelling the output stops the pipe, which cancels the source before it settles.
    await piped;
  }
}
