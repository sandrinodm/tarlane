import { describe, expect, it } from '@effect/vitest';
import { Hashing, Ids } from '@tarlane/crypto';
import { Effect } from 'effect';

import { generateTokenSecret, hashTokenSecret } from './effect.ts';
import {
  generateTokenSecret as generateTokenSecretPromise,
  hashTokenSecret as hashTokenSecretPromise,
} from './index.ts';

describe('hashTokenSecret', () => {
  it.effect('hashes to the SHA-256 test vector', () =>
    Effect.gen(function* () {
      expect(yield* hashTokenSecret('abc')).toBe(
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      );
    }).pipe(Effect.provide(Hashing.layer)),
  );

  it.effect('matches the Promise implementation', () => {
    const secrets = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    return Effect.gen(function* () {
      for (const secret of secrets) {
        expect(yield* hashTokenSecret(secret)).toBe(
          yield* Effect.promise(() => hashTokenSecretPromise(secret)),
        );
      }
    }).pipe(Effect.provide(Hashing.layer));
  });
});

describe('generateTokenSecret', () => {
  it.effect('generates prefixed URL-safe secrets with the live layer', () =>
    Effect.gen(function* () {
      expect(yield* generateTokenSecret('npm')).toMatch(/^npm_[A-Za-z0-9_-]{40}$/);
      expect(yield* generateTokenSecret('dck')).toMatch(/^dck_[A-Za-z0-9_-]{40}$/);
      expect(yield* generateTokenSecret('dbr')).toMatch(/^dbr_[A-Za-z0-9_-]{40}$/);
      expect(yield* generateTokenSecret('npm')).not.toBe(yield* generateTokenSecret('npm'));
    }).pipe(Effect.provide(Ids.layer)),
  );

  it.effect('has the same shape as the Promise implementation', () =>
    Effect.gen(function* () {
      const secret = yield* generateTokenSecret('npm');
      expect(secret).toHaveLength(generateTokenSecretPromise('npm').length);
    }).pipe(Effect.provide(Ids.layer)),
  );

  it.effect('is deterministic with the test Ids layer', () => {
    const run = generateTokenSecret('npm').pipe(Effect.provide(Ids.layerTest));
    return Effect.gen(function* () {
      const first = yield* run;
      const second = yield* run;
      expect(first).toBe(second);
      expect(first).toMatch(/^npm_[A-Za-z0-9_-]{40}$/);
    });
  });
});
