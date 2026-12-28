import { it as effectIt } from '@effect/vitest';
import { Ids } from '@tarlane/crypto';
import { GENERATED_ID_ALPHABET } from '@tarlane/db';
import { Cause, Effect, Exit, Layer } from 'effect';
import { describe, expect } from 'vite-plus/test';

import { prefixedId } from './ids.server.ts';

describe('prefixed ids', () => {
  effectIt.effect('builds a prefix and 21 characters of the database id alphabet', () =>
    Effect.gen(function* () {
      const id = yield* prefixedId('evt');
      expect(id).toMatch(/^evt_[0-9A-Za-z]{21}$/);
    }).pipe(Effect.provide(Ids.layer)),
  );

  effectIt.effect(
    'draws every character from the Ids service so specs can make ids deterministic',
    () =>
      Effect.gen(function* () {
        expect(yield* prefixedId('ses')).toBe('ses_111111111111111111111');
        expect(yield* prefixedId('ses', 4)).toBe('ses_2222');
      }).pipe(Effect.provide(Ids.layerTest)),
  );

  effectIt.effect('discards bytes outside the alphabet instead of biasing the id', () =>
    Effect.gen(function* () {
      const bytes = [0xff, 0x3e, 0x3d, 0x00, 0x41];
      const id = yield* prefixedId('wl', 3).pipe(
        Effect.provide(
          Layer.succeed(
            Ids,
            Ids.of({
              uuid: Effect.succeed('uuid'),
              randomBytes: (size) =>
                Effect.succeed(
                  Uint8Array.from({ length: size }, (_, index) => bytes[index % bytes.length] ?? 0),
                ),
            }),
          ),
        ),
      );
      // 0xff and 0x3e map past the 62-symbol alphabet, 0x3d, 0x00 and 0x41 (=1) do not.
      expect(id).toBe(
        `wl_${GENERATED_ID_ALPHABET[0x3d]}${GENERATED_ID_ALPHABET[0]}${GENERATED_ID_ALPHABET[1]}`,
      );
    }),
  );

  effectIt.effect('rejects an invalid prefix like generatePrefixedId', () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(prefixedId('Bad-Prefix'));
      expect(Exit.isFailure(exit) && String(Cause.squash(exit.cause))).toBe(
        'Error: ID prefix must contain only lowercase ASCII letters and numbers',
      );
    }).pipe(Effect.provide(Ids.layer)),
  );
});
