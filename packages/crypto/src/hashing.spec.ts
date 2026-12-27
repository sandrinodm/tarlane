import { describe, expect, it } from '@effect/vitest';
import { Effect, Exit } from 'effect';

import { toHex } from './crypto.ts';
import { Hashing } from './hashing.ts';

/**
 * Decodes a hex string into bytes.
 */
function fromHex(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
}

const digestVectors = [
  ['SHA-256', '', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
  ['SHA-256', 'abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
  ['SHA-1', 'abc', 'a9993e364706816aba3e25717850c26c9cd0d89d'],
  [
    'SHA-512',
    'abc',
    'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a' +
      '2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f',
  ],
] as const;

describe('Hashing digests', () => {
  for (const [algorithm, input, expected] of digestVectors) {
    it.effect(`computes ${algorithm} of ${JSON.stringify(input)}`, () =>
      Effect.gen(function* () {
        const hashing = yield* Hashing;
        expect(yield* hashing.digestHex(algorithm, input)).toBe(expected);
        expect(toHex(yield* hashing.digest(algorithm, input))).toBe(expected);
      }).pipe(Effect.provide(Hashing.layer)),
    );
  }

  it.effect('hashes strings as UTF-8 and bytes as given', () =>
    Effect.gen(function* () {
      const hashing = yield* Hashing;
      const text = 'héllo';
      const fromString = yield* hashing.digestHex('SHA-256', text);
      const fromBytes = yield* hashing.digestHex('SHA-256', new TextEncoder().encode(text));
      expect(fromString).toBe(fromBytes);
    }).pipe(Effect.provide(Hashing.layer)),
  );
});

describe('Hashing.hmacSha256', () => {
  it.effect('matches RFC 4231 test case 1', () =>
    Effect.gen(function* () {
      const hashing = yield* Hashing;
      const mac = yield* hashing.hmacSha256(fromHex('0b'.repeat(20)), 'Hi There');
      expect(toHex(mac)).toBe('b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7');
    }).pipe(Effect.provide(Hashing.layer)),
  );

  it.effect('matches RFC 4231 test case 2 with string inputs', () =>
    Effect.gen(function* () {
      const hashing = yield* Hashing;
      const mac = yield* hashing.hmacSha256('Jefe', 'what do ya want for nothing?');
      expect(toHex(mac)).toBe('5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
    }).pipe(Effect.provide(Hashing.layer)),
  );

  it.effect('dies on an empty key instead of signing with it', () =>
    Effect.gen(function* () {
      const hashing = yield* Hashing;
      const exit = yield* Effect.exit(hashing.hmacSha256('', 'message'));
      expect(Exit.hasDies(exit)).toBe(true);
    }).pipe(Effect.provide(Hashing.layer)),
  );
});

describe('Hashing.timingSafeEqual', () => {
  it.effect('accepts equal byte strings', () =>
    Effect.gen(function* () {
      const hashing = yield* Hashing;
      expect(hashing.timingSafeEqual(Uint8Array.of(1, 2, 3), Uint8Array.of(1, 2, 3))).toBe(true);
      expect(hashing.timingSafeEqual(new Uint8Array(), new Uint8Array())).toBe(true);
    }).pipe(Effect.provide(Hashing.layer)),
  );

  it.effect('rejects unequal byte strings and different lengths', () =>
    Effect.gen(function* () {
      const hashing = yield* Hashing;
      expect([
        hashing.timingSafeEqual(Uint8Array.of(1, 2, 3), Uint8Array.of(1, 2, 4)),
        hashing.timingSafeEqual(Uint8Array.of(1, 2, 3), Uint8Array.of(1, 2)),
        hashing.timingSafeEqual(Uint8Array.of(1, 2), Uint8Array.of(1, 2, 0)),
        hashing.timingSafeEqual(new Uint8Array(), Uint8Array.of(0)),
      ]).toEqual([false, false, false, false]);
    }).pipe(Effect.provide(Hashing.layer)),
  );
});
