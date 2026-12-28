import { it } from '@effect/vitest';
import { Hashing, Ids } from '@tarlane/crypto';
import { Effect } from 'effect';
import { describe, expect } from 'vite-plus/test';

import { hashSessionId, newSessionId } from './session-token.server.ts';

describe('session token primitives', () => {
  it.effect('creates URL-safe opaque session tokens', () =>
    Effect.gen(function* () {
      const token = yield* newSessionId;
      expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(token.length).toBeGreaterThanOrEqual(43);
    }).pipe(Effect.provide(Ids.layer)),
  );

  it.effect('hashes session tokens deterministically without returning the raw token', () =>
    Effect.gen(function* () {
      const token = 'test-session-token';
      const firstHash = yield* hashSessionId(token);
      const secondHash = yield* hashSessionId(token);
      expect(firstHash).toBe(secondHash);
      expect(firstHash).not.toBe(token);
      expect(firstHash).toMatch(/^[0-9a-f]{64}$/);
    }).pipe(Effect.provide(Hashing.layer)),
  );

  it.effect('hashes the way sessions already stored in the database were hashed', () =>
    Effect.gen(function* () {
      // SHA-256 of "opaque-token" as lowercase hex, computed independently with `shasum -a 256`.
      expect(yield* hashSessionId('opaque-token')).toBe(
        '84d3f23da9b5f51b3269566eff05d3fb23607eeef89567f9cd280b90ca0dbc5c',
      );
    }).pipe(Effect.provide(Hashing.layer)),
  );
});
