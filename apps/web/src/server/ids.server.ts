import { Ids } from '@tarlane/crypto';
import { GENERATED_ID_ALPHABET, GENERATED_ID_LENGTH } from '@tarlane/db';
import { Effect } from 'effect';

/**
 * Prefix format accepted for generated identifiers; the same rule as `generatePrefixedId`.
 */
const prefixPattern = /^[a-z][a-z0-9]*$/;

/**
 * Keeps the low six bits of a random byte, which index the 62-symbol alphabet.
 */
const SIX_BIT_MASK = 63;

/**
 * Generates a prefixed identifier such as `evt_a1B2…`: the same alphabet, length and shape as
 * `generatePrefixedId`, with randomness drawn from the `Ids` service so specs can make it
 * deterministic.
 *
 * Bytes are masked to six bits and values outside the 62-symbol alphabet are discarded, so every
 * symbol is equally likely.
 */
export const prefixedId = Effect.fn('ids.prefixedId')(function* (
  prefix: string,
  size: number = GENERATED_ID_LENGTH,
) {
  if (!prefixPattern.test(prefix)) {
    return yield* Effect.die(
      new Error('ID prefix must contain only lowercase ASCII letters and numbers'),
    );
  }

  const ids = yield* Ids;
  let id = '';
  while (id.length < size) {
    const bytes = yield* ids.randomBytes(size * 2);
    id = appendSymbols(id, bytes, size);
  }

  return `${prefix}_${id}`;
});

/**
 * Appends the alphabet symbols selected by the random bytes until the identifier reaches `size`
 * symbols. Bytes that select nothing are skipped.
 */
function appendSymbols(id: string, bytes: Uint8Array, size: number): string {
  let next = id;
  for (const byte of bytes) {
    const symbol = GENERATED_ID_ALPHABET[byte & SIX_BIT_MASK];
    if (symbol !== undefined) {
      next += symbol;
      if (next.length === size) {
        break;
      }
    }
  }

  return next;
}
