import { Schema } from 'effect';

/**
 * Largest owned block queued by the fan-out, in bytes.
 */
const FAN_OUT_BLOCK_BYTES = 64 * 1024;

/**
 * The cache copy was dropped on purpose; the client keeps its stream.
 */
export class CacheCopyAbandoned extends Schema.TaggedError<CacheCopyAbandoned>()(
  'CacheCopyAbandoned',
  {
    /**
     * `lag`: the cache fell more than the budget behind; `client_gone`: the client cancelled, so
     * there is nothing left to cache for.
     */
    reason: Schema.Literals(['lag', 'client_gone']),
  },
) {}

/**
 * Mutable state shared across the streams and pump of one {@link fanOutWithBoundedLag} instance.
 */
type FanOutState = {
  /**
   * Reader pulling chunks from the upstream source stream.
   */
  readonly reader: ReadableStreamDefaultReader<Uint8Array>;

  /**
   * Maximum size in bytes of each owned block queued to branches.
   */
  readonly blockBytes: number;

  /**
   * Maximum number of blocks allowed in either branch queue.
   */
  readonly maxQueuedEntries: number;

  /**
   * Declared total length in bytes, when known up front.
   */
  readonly expectedBytes: number | undefined;

  /**
   * Remainder of the latest source chunk waiting to be copied into an owned block.
   */
  pending: Uint8Array | undefined;

  /**
   * Read offset inside `pending`.
   */
  pendingOffset: number;

  /**
   * Whether the source reader has reported end-of-stream.
   */
  sourceEnded: boolean;

  /**
   * Total bytes copied into blocks so far.
   */
  readBytes: number;

  /**
   * Controller for the cache branch stream.
   */
  cacheController: ReadableStreamDefaultController<Uint8Array> | undefined;

  /**
   * First abandon reason recorded for the cache branch, or null while active.
   */
  abandoned: CacheCopyAbandoned['reason'] | null;

  /**
   * Whether the cache branch still accepts enqueued blocks.
   */
  cacheOpen: boolean;

  /**
   * Set once the source was read to the end and the cache branch closed with every byte queued.
   */
  cacheComplete: boolean;

  /**
   * Resolves `abandonedSignal` once when the cache copy is abandoned.
   */
  signalAbandoned: ((reason: CacheCopyAbandoned['reason']) => void) | undefined;

  /**
   * Controller for the client branch stream.
   */
  clientController: ReadableStreamDefaultController<Uint8Array> | undefined;

  /**
   * Whether the client cancelled its branch.
   */
  clientGone: boolean;

  /**
   * Resolver that wakes the pump once the client queue regains capacity.
   */
  wake: (() => void) | null;
};

/**
 * Errors the cache branch once; later calls do nothing.
 */
function dropCache(state: FanOutState, error: unknown): void {
  if (!state.cacheOpen) {
    return;
  }

  state.cacheOpen = false;
  try {
    state.cacheController?.error(error);
  } catch {
    // The consumer already closed or errored the branch.
  }
}

/**
 * Records the first abandon reason and drops the cache branch.
 */
function abandonCache(state: FanOutState, reason: CacheCopyAbandoned['reason']): void {
  state.abandoned ??= reason;
  state.signalAbandoned?.(reason);
  dropCache(state, new CacheCopyAbandoned({ reason }));
}

/**
 * Closes both branches after the source ended.
 */
function finishSource(state: FanOutState): void {
  state.clientController?.close();
  if (state.cacheOpen) {
    state.cacheOpen = false;
    state.cacheComplete = true;
    state.cacheController?.close();
  }
}

/**
 * Reads the next owned block from the source, or `null` at its end.
 */
function readBlock(state: FanOutState): Promise<Uint8Array | null> {
  const remaining =
    state.expectedBytes === undefined ? state.blockBytes : state.expectedBytes - state.readBytes;
  const block = new Uint8Array(
    remaining > 0 ? Math.min(state.blockBytes, remaining) : state.blockBytes,
  );
  let used = 0;

  /**
   * Copies bytes from `pending` into `block` until either is exhausted.
   */
  const drainPending = (): void => {
    if (state.pending === undefined) {
      return;
    }

    const count = Math.min(state.pending.byteLength - state.pendingOffset, block.byteLength - used);
    block.set(state.pending.subarray(state.pendingOffset, state.pendingOffset + count), used);
    used += count;
    state.pendingOffset += count;
    if (state.pendingOffset === state.pending.byteLength) {
      // Copy before the next pull: sources may refill and reuse the same backing buffer.
      state.pending = undefined;
    }
  };

  /**
   * Continues filling `block` until full or the source ends.
   */
  const fill = (): Promise<Uint8Array | null> => {
    drainPending();
    if (used >= block.byteLength) {
      return Promise.resolve(block.subarray(0, used));
    }

    return state.reader.read().then((next) => {
      if (next.done) {
        state.sourceEnded = true;
        return used === 0 ? null : block.subarray(0, used);
      }

      if (next.value.byteLength > 0) {
        state.pending = next.value;
        state.pendingOffset = 0;
      }

      return fill();
    });
  };
  return fill();
}

/**
 * Delivers one block to the client and cache branches, enforcing the cache lag budget.
 */
function enqueueBlock(state: FanOutState, block: Uint8Array): void {
  state.readBytes += block.byteLength;
  state.clientController?.enqueue(block);
  if (!state.cacheOpen) {
    return;
  }

  try {
    state.cacheController?.enqueue(block);
  } catch {
    state.cacheOpen = false;
  }

  if (state.cacheOpen && (state.cacheController?.desiredSize ?? 0) < 0) {
    abandonCache(state, 'lag');
  }
}

/**
 * Copies source blocks to both branches while the client keeps up.
 */
function pumpSource(state: FanOutState): Promise<void> {
  /**
   * Advances the pump by one step, waiting for client demand or the next source block.
   */
  const step = (): Promise<void> => {
    if (state.clientGone) {
      return Promise.resolve();
    }

    if ((state.clientController?.desiredSize ?? 0) <= 0) {
      return new Promise<void>((resolve) => {
        state.wake = resolve;
      }).then(step);
    }

    const nextBlock = state.sourceEnded ? Promise.resolve(null) : readBlock(state);
    return nextBlock.then((block) => {
      if (state.clientGone) {
        return undefined;
      }

      if (block === null) {
        finishSource(state);
        return undefined;
      }

      enqueueBlock(state, block);
      if (state.sourceEnded) {
        finishSource(state);
        return undefined;
      }

      return step();
    });
  };
  return step().catch((error: unknown) => {
    // The source failed: both branches see the failure.
    dropCache(state, error);
    try {
      state.clientController?.error(error);
    } catch {
      // The client already cancelled.
    }
  });
}

/**
 * Splits one stream between a client and a cache copy without letting the cache fall behind without
 * limit.
 *
 * The source is read only when the client asks for more, so a slow client slows the download
 * instead of buffering it. Each chunk also goes to the cache branch. Nonempty fragments are copied
 * into owned blocks of at most 64 KiB before queueing. Both queues hold at most the byte budget's
 * worth of blocks; if the cache exceeds that entry limit, it is errored with
 * {@link CacheCopyAbandoned} and the client carries on alone.
 *
 * A client that cancels abandons the copy too, unless the copy is already complete: the source was
 * read to its end, or `expectedBytes` (the declared length) have been read and only the
 * end-of-stream is still pending. A complete copy is closed instead, so its consumer can still
 * verify and publish it.
 */
export function fanOutWithBoundedLag(
  source: ReadableStream<Uint8Array>,
  maxLagBytes: number,
  expectedBytes?: number,
) {
  const blockBytes = Math.max(1, Math.min(FAN_OUT_BLOCK_BYTES, maxLagBytes));
  const maxQueuedEntries = Math.max(1, Math.floor(maxLagBytes / blockBytes));
  // Counting blocks bounds queue objects as well as bytes, including a short final block.
  const strategy = { highWaterMark: maxQueuedEntries, size: () => 1 };
  const state: FanOutState = {
    reader: source.getReader(),
    blockBytes,
    maxQueuedEntries,
    expectedBytes,
    pending: undefined,
    pendingOffset: 0,
    sourceEnded: false,
    readBytes: 0,
    cacheController: undefined,
    abandoned: null,
    cacheOpen: true,
    cacheComplete: false,
    signalAbandoned: undefined,
    clientController: undefined,
    clientGone: false,
    wake: null,
  };
  const abandonedSignal = new Promise<CacheCopyAbandoned['reason']>((resolve) => {
    state.signalAbandoned = resolve;
  });

  const cache = new ReadableStream<Uint8Array>(
    {
      start: (controller) => {
        state.cacheController = controller;
      },
      cancel: () => {
        state.cacheOpen = false;
      },
    },
    strategy,
  );

  // The client queue is bounded by the same budget: the pump stops reading the source
  // while the client is that far behind, so neither branch can run more than `maxLagBytes`
  // ahead of the other.
  const client = new ReadableStream<Uint8Array>(
    {
      start: (controller) => {
        state.clientController = controller;
      },
      pull: () => {
        state.wake?.();
        state.wake = null;
      },
      cancel: (reason) => {
        state.clientGone = true;
        // A copy that already holds the whole body is finished, not abandoned: the consumer
        // may be verifying or publishing it, and interrupting that would throw away a complete
        // tarball.
        const holdsDeclaredLength =
          state.expectedBytes !== undefined && state.readBytes === state.expectedBytes;
        if (!state.cacheComplete && state.cacheOpen && holdsDeclaredLength) {
          state.cacheOpen = false;
          state.cacheComplete = true;
          state.cacheController?.close();
        }

        if (!state.cacheComplete) {
          abandonCache(state, 'client_gone');
        }

        state.wake?.();
        state.wake = null;
        return state.reader.cancel(reason);
      },
    },
    strategy,
  );

  void pumpSource(state);

  // `abandonedSignal` settles when the copy is dropped. A consumer blocked writing to a
  // stalled sink never reads the errored branch, so it must be told separately to stop.
  return {
    client,
    cache,
    abandonedReason: () => state.abandoned,
    abandonedSignal,
    // Observable queue depths let callers verify the entry bound independently of payload size.
    queuedEntries: () => ({
      client: state.clientGone
        ? 0
        : maxQueuedEntries - (state.clientController?.desiredSize ?? maxQueuedEntries),
      cache:
        state.cacheOpen || state.cacheComplete
          ? maxQueuedEntries - (state.cacheController?.desiredSize ?? maxQueuedEntries)
          : 0,
      limit: maxQueuedEntries,
    }),
  };
}
