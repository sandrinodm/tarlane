import type { TestWebRuntime } from '@/test/runtime.ts';
import type { RegistryManagementFixture } from '@/test/test-utils.ts';

import { runDashboard } from '@/server/runtime/bridge.server.ts';
import { makeTestRuntime, testAdmin } from '@/test/runtime.ts';
import { createRegistryManagementFixture, seedRegistryUser } from '@/test/test-utils.ts';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const wire = vi.hoisted(() => ({ runtime: undefined as TestWebRuntime | undefined }));

vi.mock('@/server/runtime/layer.server.ts', () => ({
  webRuntime: () => wire.runtime,
}));

const {
  getAuthProviderConfigHandler,
  getCurrentUserHandler,
  requireAdminHandler,
  requireUserHandler,
} = await import('@/features/login/operations.server.ts');
const { getDockerRegistryGuideConfigHandler } =
  await import('@/features/setup/docker/operations.server.ts');
const { cleanupPublishAttemptsHandler } = await import('@/features/releases/operations.server.ts');

describe('exported operations are wired to their handlers', () => {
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

  it('answers getAuthProviderConfig and getCurrentUser', async () => {
    useRuntime(testAdmin);

    await expect(runDashboard(getAuthProviderConfigHandler())).resolves.toEqual({
      google: false,
      github: false,
      okta: false,
      auth0: false,
    });
    await expect(runDashboard(getCurrentUserHandler())).resolves.toEqual(testAdmin);
    await expect(runDashboard(requireUserHandler())).resolves.toEqual(testAdmin);
    await expect(runDashboard(requireAdminHandler())).resolves.toEqual(testAdmin);
  });

  it('rejects an anonymous requireUser with the login redirect', async () => {
    useRuntime(null);

    await expect(runDashboard(getCurrentUserHandler())).resolves.toBeNull();
    await expect(runDashboard(requireUserHandler())).rejects.toMatchObject({
      options: { to: '/login' },
    });
    await expect(runDashboard(requireAdminHandler())).rejects.toMatchObject({
      options: { to: '/login' },
    });
  });

  it('rejects a member from requireAdmin with the administrator message', async () => {
    useRuntime({ ...testAdmin, role: 'member' });

    await expect(runDashboard(requireAdminHandler())).rejects.toThrow(
      'This action requires an administrator. Ask an admin to change your role.',
    );
  });

  it('answers the Docker registry guide through the bridge', async () => {
    useRuntime(testAdmin);

    await expect(runDashboard(getDockerRegistryGuideConfigHandler())).resolves.toEqual({
      registryUrl: 'https://docker.example.com',
      isRegistryUrlConfigured: false,
    });
  });

  it('validates cleanup input before running the handler and rejects with the schema message', async () => {
    useRuntime(testAdmin);

    await expect(runDashboard(cleanupPublishAttemptsHandler({ limit: 0 }))).rejects.toThrow(
      'limit',
    );
    await expect(
      runDashboard(cleanupPublishAttemptsHandler({ dryRun: true })),
    ).resolves.toMatchObject({
      dryRun: true,
      scanned: 0,
    });
  });
});
