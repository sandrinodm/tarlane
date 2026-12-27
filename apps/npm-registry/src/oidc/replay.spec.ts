import { describe, expect, it } from '@effect/vitest';
import { Hashing } from '@tarlane/crypto';
import { applyD1Migrations } from 'cloudflare:test';
import { Effect } from 'effect';
import { beforeAll } from 'vitest';

import { testEnv } from '../test/env.ts';
import { runRegistry, runRegistryFailure } from '../test/run.ts';
import { consumeOidcReplayNonce, hashOidcJwtId } from './replay.ts';
import { hashOidcSubject } from './subjects.ts';

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

describe('OIDC replay nonce helpers', () => {
  it.live('hashes JWT ids without including the raw value', () => {
    const rawJwtId = `raw-jti-${crypto.randomUUID()}`;
    return Effect.gen(function* () {
      const hashed = yield* hashOidcJwtId({
        provider: 'github',
        issuer: 'https://token.actions.githubusercontent.com',
        subject: 'repo:tarlane-dev/registry',
        jwtId: rawJwtId,
        secret: 'test-secret',
      });
      expect(hashed).toMatch(/^sha256:[A-Za-z0-9_-]{43}$/);
      expect(hashed).not.toContain(rawJwtId);
    });
  });

  it.live('consumes a nonce once then rejects a replay', () => {
    const rawSubject = `repo:tarlane-dev/registry:${crypto.randomUUID()}`;
    return Effect.gen(function* () {
      const input = {
        provider: 'github' as const,
        issuer: 'https://token.actions.githubusercontent.com',
        subject: rawSubject,
        jwtId: 'jwt-id-replay',
        expiresAt: 1_900_000_300,
        nowSeconds: 1_900_000_000,
      };
      expect(
        yield* Effect.promise(() => runRegistry(testEnv, consumeOidcReplayNonce(input))),
      ).toBeUndefined();
      expect(
        yield* Effect.promise(() => runRegistryFailure(testEnv, consumeOidcReplayNonce(input))),
      ).toMatchObject({ reason: 'replay_detected' });
      const expectedSubjectHash = yield* hashOidcSubject(rawSubject);
      const row = yield* Effect.promise(() =>
        testEnv.DB.prepare(
          'SELECT subject_hash AS subjectHash FROM npm_oidc_replay_nonces WHERE subject_hash = ?',
        )
          .bind(expectedSubjectHash)
          .first<{ subjectHash: string }>(),
      );
      expect(row?.subjectHash).toBe(expectedSubjectHash);
      expect(row?.subjectHash).not.toContain(rawSubject);
    }).pipe(Effect.provide(Hashing.layer));
  });

  it.live('retains replay rows for JWTs accepted within expiry clock skew', () => {
    const nowSeconds = 1_900_000_000;
    const subject = `subject-skew-${crypto.randomUUID()}`;
    const jwtId = `jwt-id-skew-${crypto.randomUUID()}`;
    return Effect.gen(function* () {
      const input = {
        provider: 'github' as const,
        issuer: 'https://token.actions.githubusercontent.com',
        subject,
        jwtId,
        expiresAt: nowSeconds - 30,
        nowSeconds,
      };
      expect(
        yield* Effect.promise(() => runRegistry(testEnv, consumeOidcReplayNonce(input))),
      ).toBeUndefined();
      expect(
        yield* Effect.promise(() => runRegistryFailure(testEnv, consumeOidcReplayNonce(input))),
      ).toMatchObject({ reason: 'replay_detected' });

      const subjectHash = yield* hashOidcSubject(subject);
      const row = yield* Effect.promise(() =>
        testEnv.DB.prepare(
          'SELECT expires_at AS expiresAt FROM npm_oidc_replay_nonces WHERE subject_hash = ?',
        )
          .bind(subjectHash)
          .first<{ expiresAt: number }>(),
      );
      // exp + verifier clock skew (60) + margin (60)
      expect(row?.expiresAt).toBe(nowSeconds - 30 + 120);
    }).pipe(Effect.provide(Hashing.layer));
  });

  it('keeps the nonce until the end of the skew window after expiry', async () => {
    const expiresAt = 1_900_000_000;
    const input = {
      provider: 'github' as const,
      issuer: 'https://token.actions.githubusercontent.com',
      subject: `subject-window-${crypto.randomUUID()}`,
      jwtId: `jwt-id-window-${crypto.randomUUID()}`,
      expiresAt,
    };
    await expect(
      runRegistry(testEnv, consumeOidcReplayNonce({ ...input, nowSeconds: expiresAt - 10 })),
    ).resolves.toBeUndefined();
    // Still accepted by the verifier (exp + 60) but past exp: must be rejected as a replay.
    await [expiresAt + 1, expiresAt + 59, expiresAt + 60].reduce(async (previous, nowSeconds) => {
      await previous;
      await expect(
        runRegistryFailure(testEnv, consumeOidcReplayNonce({ ...input, nowSeconds })),
      ).resolves.toMatchObject({
        reason: 'replay_detected',
      });
    }, Promise.resolve());
  });

  it('allows the same JWT id for a different subject', async () => {
    const jwtId = `jwt-id-shared-${crypto.randomUUID()}`;
    const baseInput = {
      provider: 'github' as const,
      issuer: 'https://token.actions.githubusercontent.com',
      jwtId,
      expiresAt: 1_900_000_300,
      nowSeconds: 1_900_000_000,
    };
    await expect(
      runRegistry(
        testEnv,
        consumeOidcReplayNonce({
          ...baseInput,
          subject: `subject-a-${crypto.randomUUID()}`,
        }),
      ),
    ).resolves.toBeUndefined();
    await expect(
      runRegistry(
        testEnv,
        consumeOidcReplayNonce({
          ...baseInput,
          subject: `subject-b-${crypto.randomUUID()}`,
        }),
      ),
    ).resolves.toBeUndefined();
  });

  it('rejects a token recorded under its prior identifier until that row expires', async () => {
    const nowSeconds = 1_900_000_000;
    const recorded = {
      provider: 'circleci' as const,
      issuer: 'https://oidc.circleci.com/org/acme',
      subject: `subject-prior-${crypto.randomUUID()}`,
      jwtId: 'prior-id',
      expiresAt: nowSeconds + 300,
      nowSeconds,
    };
    const upgraded = { ...recorded, jwtId: 'current-id', priorJwtId: 'prior-id' };
    await runRegistry(testEnv, consumeOidcReplayNonce(recorded));

    // The row is kept for exp + verifier clock skew (60) + margin (60).
    await expect(
      runRegistryFailure(
        testEnv,
        consumeOidcReplayNonce({ ...upgraded, nowSeconds: 1_900_000_419 }),
      ),
    ).resolves.toMatchObject({ reason: 'replay_detected' });
    // The prior row belongs to one subject only.
    await expect(
      runRegistry(
        testEnv,
        consumeOidcReplayNonce({ ...upgraded, subject: `${recorded.subject}-other` }),
      ),
    ).resolves.toBeUndefined();
    await expect(
      runRegistry(testEnv, consumeOidcReplayNonce({ ...upgraded, nowSeconds: 1_900_000_420 })),
    ).resolves.toBeUndefined();
  });

  it('stores only the current identifier and lets one of two concurrent exchanges through', async () => {
    const input = {
      provider: 'circleci' as const,
      issuer: 'https://oidc.circleci.com/org/acme',
      subject: `subject-current-${crypto.randomUUID()}`,
      jwtId: 'current-id',
      priorJwtId: 'prior-id',
      expiresAt: 1_900_000_300,
      nowSeconds: 1_900_000_000,
    };
    const outcomes = await Promise.allSettled([
      runRegistry(testEnv, consumeOidcReplayNonce(input)),
      runRegistry(testEnv, consumeOidcReplayNonce(input)),
    ]);
    expect(outcomes.map((outcome) => outcome.status).toSorted()).toEqual(['fulfilled', 'rejected']);

    const rows = await testEnv.DB.prepare(
      'SELECT jti_hash AS jtiHash FROM npm_oidc_replay_nonces WHERE subject_hash = ?',
    )
      .bind(await runRegistry(testEnv, hashOidcSubject(input.subject)))
      .all<{ jtiHash: string }>();
    expect(rows.results).toHaveLength(1);
    // Another token with the same prior identifier is a different job, not a replay.
    await expect(
      runRegistry(testEnv, consumeOidcReplayNonce({ ...input, jwtId: 'other-job-id' })),
    ).resolves.toBeUndefined();
  });

  it.live('deletes expired replay rows before inserting', () => {
    const expiredSubject = `expired-subject-${crypto.randomUUID()}`;
    const activeSubject = `active-subject-${crypto.randomUUID()}`;
    const newSubject = `new-subject-${crypto.randomUUID()}`;
    const nowSeconds = 1_900_000_000;
    return Effect.gen(function* () {
      const expiredSubjectHash = yield* hashOidcSubject(expiredSubject);
      const activeSubjectHash = yield* hashOidcSubject(activeSubject);

      yield* Effect.promise(() =>
        testEnv.DB.prepare(
          'INSERT INTO npm_oidc_replay_nonces (provider, issuer, subject_hash, jti_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
          .bind(
            'github',
            'https://token.actions.githubusercontent.com',
            expiredSubjectHash,
            'sha256:expired',
            nowSeconds,
            nowSeconds - 100,
          )
          .run(),
      );
      yield* Effect.promise(() =>
        testEnv.DB.prepare(
          'INSERT INTO npm_oidc_replay_nonces (provider, issuer, subject_hash, jti_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
          .bind(
            'github',
            'https://token.actions.githubusercontent.com',
            activeSubjectHash,
            'sha256:active',
            nowSeconds + 1,
            nowSeconds - 100,
          )
          .run(),
      );

      expect(
        yield* Effect.promise(() =>
          runRegistry(
            testEnv,
            consumeOidcReplayNonce({
              provider: 'github',
              issuer: 'https://token.actions.githubusercontent.com',
              subject: newSubject,
              jwtId: 'jwt-id-cleanup',
              expiresAt: nowSeconds + 300,
              nowSeconds,
            }),
          ),
        ),
      ).toBeUndefined();

      const expired = yield* Effect.promise(() =>
        testEnv.DB.prepare(
          'SELECT subject_hash AS subjectHash FROM npm_oidc_replay_nonces WHERE subject_hash = ?',
        )
          .bind(expiredSubjectHash)
          .first(),
      );
      const active = yield* Effect.promise(() =>
        testEnv.DB.prepare(
          'SELECT subject_hash AS subjectHash FROM npm_oidc_replay_nonces WHERE subject_hash = ?',
        )
          .bind(activeSubjectHash)
          .first(),
      );

      expect(expired).toBeNull();
      expect(active).toEqual({ subjectHash: activeSubjectHash });
    }).pipe(Effect.provide(Hashing.layer));
  });

  it('rejects empty JWT ids', async () => {
    await expect(
      runRegistryFailure(
        testEnv,
        consumeOidcReplayNonce({
          provider: 'github',
          issuer: 'https://token.actions.githubusercontent.com',
          subject: `subject-empty-${crypto.randomUUID()}`,
          jwtId: '',
          expiresAt: 1_900_000_300,
          nowSeconds: 1_900_000_000,
        }),
      ),
    ).resolves.toMatchObject({ reason: 'invalid_jti' });
  });

  it('does not report non-conflict insert failures as replay', async () => {
    await expect(
      runRegistry(
        { ...testEnv, DB: createDbThatFailsOnReplayInsert(testEnv.DB) },
        consumeOidcReplayNonce({
          provider: 'github',
          issuer: 'https://token.actions.githubusercontent.com',
          subject: `subject-db-failure-${crypto.randomUUID()}`,
          jwtId: 'jwt-id-db-failure',
          expiresAt: 1_900_000_300,
          nowSeconds: 1_900_000_000,
        }),
      ),
    ).rejects.toThrow('forced replay insert failure');
  });

  it('does not report check constraint failures as replay', async () => {
    const message = 'CHECK constraint failed: npm_oidc_replay_nonces_provider_check';
    await expect(
      runRegistry(
        {
          ...testEnv,
          DB: createDbThatFailsOnReplayInsert(testEnv.DB, message),
        },
        consumeOidcReplayNonce({
          provider: 'github',
          issuer: 'https://token.actions.githubusercontent.com',
          subject: `subject-check-failure-${crypto.randomUUID()}`,
          jwtId: 'jwt-id-check-failure',
          expiresAt: 1_900_000_300,
          nowSeconds: 1_900_000_000,
        }),
      ),
    ).rejects.toThrow(message);
  });
});

function createDbThatFailsOnReplayInsert(
  db: D1Database,
  message = 'forced replay insert failure',
): D1Database {
  return new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') {
        return (query: string) => {
          const statement = target.prepare(query);

          if (!/insert\s+into\s+"?npm_oidc_replay_nonces"?/i.test(query)) {
            return statement;
          }

          return failingStatement(statement, message);
        };
      }

      if (property === 'batch') {
        return target.batch.bind(target);
      }

      if (property === 'exec') {
        return target.exec.bind(target);
      }

      if (property === 'withSession') {
        return target.withSession.bind(target);
      }

      return undefined;
    },
  });
}

function failingStatement(statement: D1PreparedStatement, message: string): D1PreparedStatement {
  return new Proxy(statement, {
    get(statementTarget, statementProperty) {
      if (statementProperty === 'bind') {
        return (...values: Array<unknown>) =>
          failingStatement(statementTarget.bind(...values), message);
      }

      if (statementProperty === 'run') {
        return () => Promise.reject(new Error(message));
      }

      if (statementProperty === 'first') {
        return statementTarget.first.bind(statementTarget);
      }

      if (statementProperty === 'all') {
        return () => Promise.reject(new Error(message));
      }

      if (statementProperty === 'raw') {
        return statementTarget.raw.bind(statementTarget);
      }

      return undefined;
    },
  });
}
