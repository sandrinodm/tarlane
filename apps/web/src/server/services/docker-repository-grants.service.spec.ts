import type { DatabaseClient } from '@tarlane/db/d1';

import { runWithClient, testServices } from '@/test/runtime.ts';
import { it as effectIt } from '@effect/vitest';
import { runSql } from '@tarlane/db/test/client';
import { Effect, Exit, Layer } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import type { RegistryManagementFixture } from '../../test/test-utils.ts';
import type { DockerGrantDeletionAuditOptions } from './docker-repository-grants.service.ts';

import { createRegistryManagementFixture } from '../../test/test-utils.ts';
import {
  DOCKER_CREDENTIAL_ACCESS_MESSAGE,
  DOCKER_CREDENTIAL_TARGET_MESSAGE,
  DOCKER_GRANT_INVALID_MEMBER_MESSAGE,
  DOCKER_GRANT_NOT_FOUND_MESSAGE,
  DOCKER_GRANT_REPOSITORY_NOT_FOUND_MESSAGE,
  DOCKER_GRANT_USER_NOT_FOUND_MESSAGE,
  DOCKER_MAINTAINER_ACCESS_MESSAGE,
  DOCKER_NAMESPACE_PATTERN,
  DOCKER_SELF_GRANT_MESSAGE,
  dockerGrantConflictMessage,
  DockerGrantError,
  DockerGrants,
  dockerManageAccessMessage,
  normalizeDockerCredentialTarget,
  requireNotSelfGrant,
} from './docker-repository-grants.service.ts';

/**
 * Throws unless a member's grants allow a push or delete credential for the target.
 */
function assertMemberCanUseDockerTarget(db: DatabaseClient, userId: string, target: string) {
  return runWithClient(
    db,
    DockerGrants.use((grants) => grants.assertMemberCanUseTarget(userId, target)),
    DockerGrants.layer,
  );
}

/**
 * Builds one deletion audit row for every Docker grant a user holds.
 */
function loadDockerGrantsDeletionAuditRows(
  db: DatabaseClient,
  userId: string,
  options: DockerGrantDeletionAuditOptions = {},
) {
  return runWithClient(
    db,
    DockerGrants.use((grants) => grants.loadDeletionAuditRows(userId, options)),
    DockerGrants.layer,
  );
}

describe('Docker grant messages', () => {
  it('keeps the literal messages the dashboard shows', () => {
    expect(DOCKER_CREDENTIAL_ACCESS_MESSAGE).toBe(
      'You can only create push or delete credentials for repositories you have access to.',
    );
    expect(DOCKER_SELF_GRANT_MESSAGE).toBe(
      "You can't grant access to yourself; ask another owner or an administrator.",
    );
    expect(DOCKER_CREDENTIAL_TARGET_MESSAGE).toBe(
      'Enter a repository such as team/api, a namespace such as team/*, or leave it empty for all repositories.',
    );
    expect(DOCKER_MAINTAINER_ACCESS_MESSAGE).toBe('You need maintainer access to this repository.');
    expect(DOCKER_GRANT_USER_NOT_FOUND_MESSAGE).toBe('User was not found.');
    expect(DOCKER_GRANT_INVALID_MEMBER_MESSAGE).toBe(
      'Repository roles can only be given to members.',
    );
    expect(DOCKER_GRANT_REPOSITORY_NOT_FOUND_MESSAGE).toBe('Docker repository was not found.');
    expect(DOCKER_GRANT_NOT_FOUND_MESSAGE).toBe('Grant was not found.');
    expect(DOCKER_NAMESPACE_PATTERN.source).toBe('^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$');
  });

  it('builds the data-dependent messages exactly as the old errors did', () => {
    expect(dockerGrantConflictMessage('maintainer@example.com', 'maintainer')).toBe(
      'maintainer@example.com already has maintainer access; change the role instead.',
    );
    expect(dockerGrantConflictMessage('a@b.c', 'owner')).toBe(
      'a@b.c already has owner access; change the role instead.',
    );
    expect(dockerManageAccessMessage({ namespace: 'team' })).toBe(
      'You need to be an owner of this namespace to manage its access.',
    );
    expect(dockerManageAccessMessage({ repositoryName: 'team/api' })).toBe(
      'You need to be an owner of this repository to manage its access.',
    );
  });

  it('carries a client-facing reason and message', () => {
    const error = new DockerGrantError({ reason: 'conflict', message: 'x' });
    expect(error).toMatchObject({
      _tag: 'DockerGrantError',
      reason: 'conflict',
      message: 'x',
      clientFacing: true,
    });
  });
});

describe('requireNotSelfGrant', () => {
  effectIt.effect('lets administrators and other users through', () =>
    Effect.gen(function* () {
      expect(
        Exit.isSuccess(
          yield* Effect.exit(
            requireNotSelfGrant({ id: 'a', role: 'admin' }, 'a', { from: null, to: 'owner' }),
          ),
        ),
      ).toBe(true);
      expect(
        Exit.isSuccess(
          yield* Effect.exit(
            requireNotSelfGrant({ id: 'a', role: 'member' }, 'b', { from: null, to: 'owner' }),
          ),
        ),
      ).toBe(true);
    }),
  );

  effectIt.effect('refuses raising your own role and allows lowering or removing it', () =>
    Effect.gen(function* () {
      const actor = { id: 'a', role: 'member' as const };
      expect(
        Exit.isFailure(
          yield* Effect.exit(requireNotSelfGrant(actor, 'a', { from: null, to: 'maintainer' })),
        ),
      ).toBe(true);
      expect(
        Exit.isFailure(
          yield* Effect.exit(requireNotSelfGrant(actor, 'a', { from: 'maintainer', to: 'owner' })),
        ),
      ).toBe(true);
      expect(
        Exit.isSuccess(
          yield* Effect.exit(requireNotSelfGrant(actor, 'a', { from: 'owner', to: 'maintainer' })),
        ),
      ).toBe(true);
      expect(
        Exit.isSuccess(
          yield* Effect.exit(requireNotSelfGrant(actor, 'a', { from: 'maintainer', to: null })),
        ),
      ).toBe(true);
    }),
  );
});

describe('normalizeDockerCredentialTarget', () => {
  it('accepts repositories, namespace wildcards and the global wildcard', () => {
    expect(normalizeDockerCredentialTarget(' Team/API ')).toBe('team/api');
    expect(normalizeDockerCredentialTarget('Team/*')).toBe('team/*');
    expect(normalizeDockerCredentialTarget('*')).toBe('*');
    expect(normalizeDockerCredentialTarget('bad/*/x')).toBeNull();
    expect(normalizeDockerCredentialTarget('-x/*')).toBeNull();
  });
});

describe('DockerGrants service and Promise shims', () => {
  let fixture: RegistryManagementFixture;

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    await runSql(
      fixture.db.batch(
        [
          {
            id: 'covered',
            email: 'covered@example.com',
            role: 'member',
            createdAt: 100,
            updatedAt: 100,
          },
          {
            id: 'stranger',
            email: 'stranger@example.com',
            role: 'member',
            createdAt: 100,
            updatedAt: 100,
          },
        ].map((record) => fixture.db`INSERT INTO "users" ${fixture.db.insert(record)}`),
      ),
    );
    await runSql(
      fixture.db`INSERT INTO "docker_repositories" ${fixture.db.insert({
        name: 'team/api',
        normalizedName: 'team/api',
        namespace: 'team',
        visibility: 'private',
        createdAt: 100,
        updatedAt: 100,
      })}`,
    );
    await runSql(
      fixture.db.batch(
        [
          {
            id: 'dgr_a',
            userId: 'covered',
            repositoryName: 'team/api',
            role: 'maintainer',
            createdAt: 100,
          },
          { id: 'dgr_b', userId: 'covered', namespace: 'other', role: 'owner', createdAt: 100 },
        ].map(
          (record) =>
            fixture.db`INSERT INTO "docker_repository_grants" ${fixture.db.insert(record)}`,
        ),
      ),
    );
  });

  afterEach(() => {
    fixture.close();
  });

  const provideGrants = <A, E>(effect: Effect.Effect<A, E, DockerGrants>) =>
    effect.pipe(
      Effect.provide(DockerGrants.layer.pipe(Layer.provide(testServices({ db: fixture.db })))),
    );

  effectIt.effect(
    'rejects an uncovered credential target with the access message, as a Promise and as an Effect',
    () =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          expect(
            assertMemberCanUseDockerTarget(fixture.db, 'stranger', 'team/api'),
          ).rejects.toThrow(DOCKER_CREDENTIAL_ACCESS_MESSAGE),
        );
        yield* Effect.promise(() =>
          expect(assertMemberCanUseDockerTarget(fixture.db, 'covered', '*')).rejects.toThrow(
            DOCKER_CREDENTIAL_ACCESS_MESSAGE,
          ),
        );
        yield* Effect.promise(() =>
          expect(
            assertMemberCanUseDockerTarget(fixture.db, 'covered', 'team/api'),
          ).resolves.toBeUndefined(),
        );
        yield* Effect.promise(() =>
          expect(
            assertMemberCanUseDockerTarget(fixture.db, 'covered', 'other/*'),
          ).resolves.toBeUndefined(),
        );

        const denied = yield* provideGrants(
          DockerGrants.use((grants) => grants.assertMemberCanUseTarget('stranger', 'team/api')),
        ).pipe(Effect.flip);
        expect(denied.message).toBe(DOCKER_CREDENTIAL_ACCESS_MESSAGE);
        expect(
          Exit.isSuccess(
            yield* provideGrants(
              DockerGrants.use((grants) => grants.assertMemberCanUseTarget('covered', 'team/api')),
            ).pipe(Effect.exit),
          ),
        ).toBe(true);
      }),
  );

  it('builds deletion audit rows through the Promise shim', async () => {
    const rows = await loadDockerGrantsDeletionAuditRows(fixture.db, 'covered', {
      actor: { userId: 'admin', label: 'admin@example.com' },
      now: 700,
    });
    expect(
      rows.map((row) => [
        row.eventType,
        row.targetType,
        row.targetId,
        row.createdAt,
        row.actorUserId,
      ]),
    ).toEqual([
      ['docker.repository_grant.delete', 'docker_repository', 'team/api', 700, 'admin'],
      ['docker.repository_grant.delete', 'docker_namespace', 'other', 700, 'admin'],
    ]);
    expect(new Set(rows.map((row) => row.id)).size).toBe(2);
    expect(rows[0]?.id).toMatch(/^evt_/);
    await expect(loadDockerGrantsDeletionAuditRows(fixture.db, 'stranger')).resolves.toEqual([]);
  });
});
