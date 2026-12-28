import type { TestWebRuntime } from '@/test/runtime.ts';
import type { RegistryManagementFixture } from '@/test/test-utils.ts';

import { runDashboard } from '@/server/runtime/bridge.server.ts';
import { makeTestRuntime, testAdmin } from '@/test/runtime.ts';
import { createRegistryManagementFixture, seedRegistryUser } from '@/test/test-utils.ts';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const wire = vi.hoisted(() => ({ runtime: undefined as unknown }));

vi.mock('@/server/runtime/layer.server.ts', () => ({
  webRuntime: () => wire.runtime,
}));

const { getDockerOperationsSnapshotHandler } =
  await import('@/features/images/operations/operations.server.ts');
const {
  createDockerCredentialHandler,
  listDockerCredentialsHandler,
  revokeDockerCredentialHandler,
} = await import('@/features/tokens/docker/operations.server.ts');
const { createTokenHandler, revokeTokenHandler } =
  await import('@/features/tokens/npm/operations.server.ts');
const { getPackageDetailHandler } = await import('@/features/packages/detail/operations.server.ts');
const { getPackageDownloadsHandler, listPackageFilesHandler, readPackageFileHandler } =
  await import('@/features/packages/files/operations.server.ts');
const { listPackagesHandler } = await import('@/features/packages/inventory/operations.server.ts');

const adminRequired = 'This action requires an administrator. Ask an admin to change your role.';

describe('token and read-only operations are wired to their handlers', () => {
  let fixture: RegistryManagementFixture;
  let runtime: TestWebRuntime | undefined;

  /**
   * Replaces the runtime the bridge runs handlers on.
   */
  function useRuntime(user: typeof testAdmin | null) {
    runtime = makeTestRuntime({ db: fixture.db, user });
    wire.runtime = runtime;
  }

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    await seedRegistryUser(fixture.db, testAdmin);
  });

  afterAll(async () => {
    await runtime?.dispose();
  });

  it('validates read-only input before running the handler, then answers', async () => {
    useRuntime(testAdmin);

    await expect(runDashboard(listPackagesHandler({ limit: 0 }))).rejects.toThrow('limit');
    await expect(runDashboard(listPackagesHandler(undefined))).resolves.toMatchObject({
      packages: [],
      metrics: { packageCount: 0 },
    });
    await expect(runDashboard(getDockerOperationsSnapshotHandler())).resolves.toMatchObject({
      uploads: [],
      failedPushes: [],
    });
    await expect(runDashboard(getPackageDetailHandler({ packageName: '   ' }))).rejects.toThrow(
      'packageName',
    );
    await expect(
      runDashboard(getPackageDetailHandler({ packageName: '@acme/missing' })),
    ).resolves.toBeNull();
    await expect(
      runDashboard(listPackageFilesHandler({ packageName: 'a b', version: '1.0.0' })),
    ).rejects.toThrow('Enter a valid npm package name.');
    await expect(
      runDashboard(listPackageFilesHandler({ packageName: 'widget', version: '1.0.0' })),
    ).resolves.toBeNull();
    await expect(
      runDashboard(
        readPackageFileHandler({ packageName: 'widget', version: '1.0.0', path: 'index.js' }),
      ),
    ).resolves.toBeNull();
    await expect(
      runDashboard(getPackageDownloadsHandler({ packageName: 'widget' })),
    ).resolves.toEqual({
      configured: false,
    });
  });

  it('sends anonymous requests to the login page', async () => {
    useRuntime(null);
    const login = { options: { to: '/login' } };
    await expect(runDashboard(listPackagesHandler(undefined))).rejects.toMatchObject(login);
    await expect(runDashboard(getDockerOperationsSnapshotHandler())).rejects.toMatchObject(login);
    await expect(
      runDashboard(getPackageDetailHandler({ packageName: 'widget' })),
    ).rejects.toMatchObject(login);
    await expect(
      runDashboard(listPackageFilesHandler({ packageName: 'widget', version: '1.0.0' })),
    ).rejects.toMatchObject(login);
    await expect(
      runDashboard(getPackageDownloadsHandler({ packageName: 'widget' })),
    ).rejects.toMatchObject(login);
    await expect(runDashboard(createTokenHandler({ name: 'ci' }))).rejects.toMatchObject(login);
    await expect(runDashboard(revokeTokenHandler({ tokenId: 'token-a' }))).rejects.toMatchObject(
      login,
    );
    await expect(
      runDashboard(
        createDockerCredentialHandler({ name: 'ci', description: '', repositoryTarget: '' }),
      ),
    ).rejects.toMatchObject(login);
    await expect(runDashboard(listDockerCredentialsHandler(undefined))).rejects.toMatchObject(
      login,
    );
    await expect(
      runDashboard(revokeDockerCredentialHandler({ credentialId: 'dck-a' })),
    ).rejects.toMatchObject(login);
  });

  it('creates, lists and revokes tokens through the operations', async () => {
    useRuntime(testAdmin);

    await expect(runDashboard(createTokenHandler({ name: 'n'.repeat(81) }))).rejects.toThrow(
      'Name must be at most 80 characters.',
    );
    const token = await runDashboard(createTokenHandler({ name: 'CI' }));
    expect(token).toEqual({
      id: expect.stringMatching(/^tok_/),
      secret: expect.stringMatching(/^npm_/),
      mask: expect.any(String),
    });
    await expect(runDashboard(revokeTokenHandler({ tokenId: token.id }))).resolves.toEqual({
      ok: true,
    });

    await expect(
      runDashboard(
        createDockerCredentialHandler({
          name: 'x'.repeat(81),
          description: '',
          repositoryTarget: '',
        }),
      ),
    ).rejects.toThrow('Name must be at most 80 characters.');
    const credential = await runDashboard(
      createDockerCredentialHandler({ name: 'Docker', description: '', repositoryTarget: '' }),
    );
    expect(credential).toEqual({
      id: expect.stringMatching(/^dck_/),
      secret: expect.stringMatching(/^dck_/),
      mask: expect.any(String),
    });
    await expect(runDashboard(listDockerCredentialsHandler(undefined))).resolves.toMatchObject({
      hasMore: false,
      credentials: [{ id: credential.id, grants: ['repository:*:pull', 'repository:*:push'] }],
    });
    await expect(
      runDashboard(revokeDockerCredentialHandler({ credentialId: credential.id })),
    ).resolves.toEqual({ ok: true });
  });

  it('rejects a member with the administrator message and no write', async () => {
    useRuntime({ ...testAdmin, role: 'member' });

    await expect(
      runDashboard(createTokenHandler({ name: 'CI', permissions: ['publish'], scopeType: 'all' })),
    ).rejects.toThrow(adminRequired);
    await expect(
      runDashboard(
        createDockerCredentialHandler({
          name: 'Cat',
          description: '',
          repositoryTarget: '',
          actions: [],
          catalog: true,
        }),
      ),
    ).rejects.toThrow(adminRequired);
    await expect(runDashboard(revokeTokenHandler({ tokenId: 'missing' }))).rejects.toThrow(
      adminRequired,
    );
    await expect(
      runDashboard(revokeDockerCredentialHandler({ credentialId: 'missing' })),
    ).rejects.toThrow(adminRequired);
    expect(
      fixture.sqlStatements.filter((statement) =>
        /^insert into "(npm_tokens|docker_credentials|audit_logs)"/i.test(statement),
      ),
    ).toEqual([]);
  });
});
