import type { Env } from '@/server/env.server.ts';
import type { AuthenticatedUser } from '@/server/runtime/current-user.server.ts';
import type { TestWebRuntime } from '@/test/runtime.ts';
import type { RegistryManagementFixture } from '@/test/test-utils.ts';

import { runDashboard } from '@/server/runtime/bridge.server.ts';
import { makeTestRuntime, testAdmin } from '@/test/runtime.ts';
import { createRegistryManagementFixture, seedRegistryUser } from '@/test/test-utils.ts';
import { runSql } from '@tarlane/db/test/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const wire = vi.hoisted(() => ({ runtime: undefined as unknown }));

vi.mock('@/server/runtime/layer.server.ts', () => ({
  webRuntime: () => wire.runtime,
}));

const {
  deleteDockerTagHandler,
  getDockerImageDetailHandler,
  listDockerImagesHandler,
  setDockerRepositoryVisibilityHandler,
} = await import('@/features/images/operations.server.ts');
const {
  createDockerRepositoryGrantHandler,
  deleteDockerRepositoryGrantHandler,
  getDockerGrantCandidatesHandler,
  getMyDockerAccessHandler,
  getUserDockerGrantsHandler,
  updateDockerRepositoryGrantRoleHandler,
} = await import('@/features/access/docker/operations.server.ts');

const member = {
  id: 'member-a',
  email: 'member@example.com',
  displayName: null,
  role: 'member' as const,
};

describe('Docker grant and image operations are wired to their handlers', () => {
  let fixture: RegistryManagementFixture;
  let runtime: TestWebRuntime | undefined;

  /**
   * Replaces the runtime the bridge runs handlers on.
   */
  function useRuntime(user: AuthenticatedUser | null, env: Partial<Env> = {}) {
    runtime = makeTestRuntime({ db: fixture.db, user, env });
    wire.runtime = runtime;
  }

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    await seedRegistryUser(fixture.db, testAdmin);
    await seedRegistryUser(fixture.db, { id: member.id, email: member.email, role: 'member' });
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
    fixture.sqlStatements.length = 0;
  });

  afterEach(async () => {
    await runtime?.dispose();
    fixture.close();
  });

  it('answers the signed-in user their access through the bridge', async () => {
    useRuntime(member);

    await expect(runDashboard(getMyDockerAccessHandler())).resolves.toEqual({
      repositories: [],
      namespaces: [],
      coveredRepositories: [],
      deleteEnabled: false,
    });

    useRuntime(member, { DOCKER_ENABLE_DELETE: 'true' });
    await expect(runDashboard(getMyDockerAccessHandler())).resolves.toMatchObject({
      deleteEnabled: true,
    });
  });

  it('redirects anonymous requests to the login page before any query', async () => {
    useRuntime(null);

    await expect(runDashboard(getMyDockerAccessHandler())).rejects.toMatchObject({
      options: { to: '/login' },
    });
    await expect(runDashboard(listDockerImagesHandler())).rejects.toMatchObject({
      options: { to: '/login' },
    });
    await expect(
      runDashboard(deleteDockerTagHandler({ repository: 'team/api', tag: 'latest' })),
    ).rejects.toMatchObject({
      options: { to: '/login' },
    });
    expect(fixture.sqlStatements).toEqual([]);
  });

  it('validates input before any user check or query and rejects with the schema message', async () => {
    useRuntime(null);

    await expect(
      runDashboard(getDockerImageDetailHandler({ repository: 'Team/API' })),
    ).rejects.toThrow('Invalid Docker repository name');
    await expect(
      runDashboard(
        createDockerRepositoryGrantHandler({
          userId: 'u',
          repositoryName: 'team/api',
          namespace: 'team',
          role: 'owner',
        }),
      ),
    ).rejects.toThrow('Choose either a repository or a namespace.');
    await expect(
      runDashboard(getDockerGrantCandidatesHandler({ repository: ' ' })),
    ).rejects.toThrow('Invalid Docker repository name');
    expect(fixture.sqlStatements).toEqual([]);
  });

  it('denies a member another user grant list before any query', async () => {
    useRuntime(member);

    await expect(
      runDashboard(getUserDockerGrantsHandler({ userId: testAdmin.id })),
    ).rejects.toThrow('This action requires an administrator. Ask an admin to change your role.');
    expect(fixture.sqlStatements).toEqual([]);
  });

  it('checks repository access before the delete switch, and the switch before reading the tag', async () => {
    useRuntime(member);
    await expect(
      runDashboard(deleteDockerTagHandler({ repository: 'team/api', tag: 'latest' })),
    ).rejects.toThrow('You need maintainer access to this repository.');
    // Only the grant lookup ran: no tag was read, nothing was written.
    expect(fixture.sqlStatements).toHaveLength(1);
    expect(fixture.sqlStatements[0]).toContain('docker_repository_grants');

    fixture.sqlStatements.length = 0;
    useRuntime(testAdmin);
    await expect(
      runDashboard(deleteDockerTagHandler({ repository: 'team/api', tag: 'latest' })),
    ).rejects.toThrow('Docker delete is disabled.');
    expect(fixture.sqlStatements).toEqual([]);
  });

  it('keeps public visibility administrator-only without touching the repository', async () => {
    useRuntime(member);

    await expect(
      runDashboard(
        setDockerRepositoryVisibilityHandler({ repository: 'team/api', visibility: 'public' }),
      ),
    ).rejects.toThrow('This action requires an administrator. Ask an admin to change your role.');
    expect(fixture.sqlStatements).toEqual([]);
  });

  it('checks that the actor manages the target before reading the member or the grant target', async () => {
    useRuntime(member);

    await expect(
      runDashboard(
        createDockerRepositoryGrantHandler({
          userId: testAdmin.id,
          repositoryName: 'team/api',
          role: 'owner',
        }),
      ),
    ).rejects.toThrow('You need to be an owner of this repository to manage its access.');
    await expect(
      runDashboard(getDockerGrantCandidatesHandler({ repository: 'team/api' })),
    ).rejects.toThrow('You need to be an owner of this repository to manage its access.');
    // Only the viewer's own grants were read (twice), never users or repositories.
    expect(fixture.sqlStatements).toHaveLength(2);
    expect(
      fixture.sqlStatements.every((statement) => statement.includes('docker_repository_grants')),
    ).toBe(true);
  });

  it('reports a missing grant to a signed-in member and ignores a missing grant on delete', async () => {
    useRuntime(member);

    await expect(
      runDashboard(updateDockerRepositoryGrantRoleHandler({ grantId: 'missing', role: 'owner' })),
    ).rejects.toThrow('Grant was not found.');
    await expect(
      runDashboard(deleteDockerRepositoryGrantHandler({ grantId: 'missing' })),
    ).resolves.toEqual({
      ok: true,
      deleted: false,
    });
  });
});
