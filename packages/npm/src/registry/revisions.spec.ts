import { it, expect } from '@effect/vitest';
import { Ids } from '@tarlane/crypto';
import { Effect } from 'effect';

import { nextMetadataRevision } from './revisions.ts';

it.effect('starts a new generation and increments an existing one', () =>
  Effect.gen(function* () {
    expect(yield* nextMetadataRevision(null)).toMatch(/^1-[0-9a-f]{16}$/);
    expect(yield* nextMetadataRevision('7-abcdef')).toMatch(/^8-[0-9a-f]{16}$/);
  }).pipe(Effect.provide(Ids.layerTest)),
);
