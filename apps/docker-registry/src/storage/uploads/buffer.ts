/**
 * Threshold below which streamed upload frames are copied into a bounded coalescing slab so tiny
 * frames cannot accumulate millions of `Uint8Array` wrappers in Worker memory.
 */
const COALESCE_SLAB_BYTES = 64 * 1024;

/**
 * Coalescing byte buffer for unknown-length upload streams.
 *
 * Frames at or above {@link COALESCE_SLAB_BYTES} are kept zero-copy, while smaller frames are
 * packed sequentially into fixed 64 KiB slabs. Both the wrapper array length and total heap stay
 * strictly bounded regardless of how small incoming frames are.
 */
export type CoalescingBuffer = {
  /**
   * Number of bytes currently buffered.
   */
  readonly size: () => number;

  /**
   * Appends a non-empty frame to the buffer.
   */
  readonly push: (piece: Uint8Array) => void;

  /**
   * Drains all buffered bytes into one exact-sized `Uint8Array` and resets the buffer.
   */
  readonly drain: () => Uint8Array;
};

/**
 * Creates an empty {@link CoalescingBuffer}.
 */
export function createCoalescingBuffer(): CoalescingBuffer {
  let parts: Array<Uint8Array> = [];
  let slab: Uint8Array | null = null;
  let slabUsed = 0;
  let total = 0;

  return {
    size: () => total,
    push: (piece) => {
      if (piece.byteLength === 0) {
        return;
      }

      if (piece.byteLength >= COALESCE_SLAB_BYTES) {
        if (slab !== null && slabUsed > 0) {
          parts.push(slabUsed === slab.byteLength ? slab : slab.slice(0, slabUsed));
          slab = null;
          slabUsed = 0;
        }

        parts.push(piece);
        total += piece.byteLength;
        return;
      }

      let pieceOffset = 0;
      while (pieceOffset < piece.byteLength) {
        if (slab === null) {
          slab = new Uint8Array(COALESCE_SLAB_BYTES);
          slabUsed = 0;
        }

        const take = Math.min(piece.byteLength - pieceOffset, slab.byteLength - slabUsed);
        slab.set(piece.subarray(pieceOffset, pieceOffset + take), slabUsed);
        slabUsed += take;
        pieceOffset += take;
        if (slabUsed === slab.byteLength) {
          parts.push(slab);
          slab = null;
          slabUsed = 0;
        }
      }

      total += piece.byteLength;
    },
    drain: () => {
      if (slab !== null && slabUsed > 0) {
        parts.push(slabUsed === slab.byteLength ? slab : slab.subarray(0, slabUsed));
        slab = null;
        slabUsed = 0;
      }

      const bytes = concatBytes(parts, total);
      parts = [];
      total = 0;
      return bytes;
    },
  };
}

/**
 * Joins buffered body pieces into one exact-sized byte array.
 */
function concatBytes(parts: Array<Uint8Array>, size: number): Uint8Array {
  if (
    parts.length === 1 &&
    parts[0] !== undefined &&
    parts[0].byteOffset === 0 &&
    parts[0].byteLength === parts[0].buffer.byteLength
  ) {
    return parts[0];
  }

  const bytes = new Uint8Array(size);
  let position = 0;
  for (const part of parts) {
    bytes.set(part, position);
    position += part.byteLength;
  }

  return bytes;
}
