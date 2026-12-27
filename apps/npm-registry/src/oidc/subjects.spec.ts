import { expect, layer } from '@effect/vitest';
import { Hashing } from '@tarlane/crypto';
import { Effect } from 'effect';

import { hashOidcSubject } from './subjects.ts';

layer(Hashing.layer)('OIDC subject hashing', (it) => {
  it.effect('derives deterministic namespaced SHA-256 hashes without storing the raw subject', () =>
    Effect.gen(function* () {
      const subject = 'repo:tarlane-dev/registry:environment:production';
      const firstHash = yield* hashOidcSubject(subject);
      const secondHash = yield* hashOidcSubject(subject);

      expect(firstHash).toBe('sha256:TOaRKskHAeNNB3AX-KnNVssUHA05rBev47Wv4mLnEzM');
      expect(secondHash).toBe(firstHash);
      expect(firstHash).toMatch(/^sha256:[A-Za-z0-9_-]{43}$/);
      expect(firstHash).not.toContain(subject);
    }),
  );

  it.effect('produces different durable hashes for different provider subjects', () =>
    Effect.gen(function* () {
      expect(yield* hashOidcSubject('repo:tarlane-dev/registry:ref:refs/heads/main')).not.toBe(
        yield* hashOidcSubject('repo:tarlane-dev/registry:environment:production'),
      );
    }),
  );
});
