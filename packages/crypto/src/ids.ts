import { Context, Effect, Layer } from 'effect';
import { SecureRandom } from 'effect/crypto';

/**
 * Hex digits in the last group of a UUID, which holds the test layer's counter.
 */
const UUID_TAIL_DIGITS = 12;

/**
 * Keeps the low byte of the test layer's counter, which fills random bytes.
 */
const LOW_BYTE_MASK = 0xff;

/**
 * Source of random identifiers and bytes.
 *
 * Code that needs a UUID or random bytes reads them from this service instead of calling `crypto`
 * directly, so tests can swap in a deterministic source with `Ids.layerTest`.
 */
export class Ids extends Context.Service<
  Ids,
  {
    /**
     * Random UUID v4, lowercase with hyphens (same format as `crypto.randomUUID()`).
     */
    readonly uuid: Effect.Effect<string>;

    /**
     * `size` cryptographically random bytes.
     */
    readonly randomBytes: (size: number) => Effect.Effect<Uint8Array>;
  }
>()('@tarlane/crypto/Ids') {
  /**
   * Live layer backed by `SecureRandom` over Web Crypto, which exists in workerd, Node and
   * browsers, so neither operation can fail.
   */
  static readonly layer: Layer.Layer<Ids> = Layer.effect(
    Ids,
    Effect.gen(function* () {
      const secureRandom = yield* SecureRandom.SecureRandom;
      return Ids.of({
        uuid: secureRandom.uuidV4(),
        randomBytes: (size) => secureRandom.randomBytes(size),
      });
    }),
  ).pipe(Layer.provide(SecureRandom.layerWebCrypto));

  /**
   * Deterministic layer for tests. UUIDs count up from `00000000-0000-4000-8000-000000000001`, and
   * random bytes repeat the low byte of the same counter. Every build of the layer restarts at 1.
   */
  static readonly layerTest: Layer.Layer<Ids> = Layer.sync(Ids, () => {
    let counter = 0;
    /**
     * Advances the shared counter.
     */
    const next = () => ++counter;

    return Ids.of({
      uuid: Effect.sync(
        () => `00000000-0000-4000-8000-${String(next()).padStart(UUID_TAIL_DIGITS, '0')}`,
      ),
      randomBytes: (size) => Effect.sync(() => new Uint8Array(size).fill(next() & LOW_BYTE_MASK)),
    });
  });
}
