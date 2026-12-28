import type { TestContext } from '@/test/runtime.ts';

import { RecordedHeaders } from '@/server/runtime/request.server.ts';
import { runRaw, runTest, testLayer } from '@/test/runtime.ts';
import { createRegistryManagementFixture } from '@/test/test-utils.ts';
import { Effect, Exit } from 'effect';
import { describe, expect, it } from 'vite-plus/test';

import { getDockerRegistryGuideConfigHandler } from './operations.server.ts';

const fixture = createRegistryManagementFixture();

/**
 * Runs the guide handler with the given public registry URL bindings.
 */
function getDockerRegistryGuideConfig(
  env: { NPM_REGISTRY_PUBLIC_URL?: string; DOCKER_REGISTRY_PUBLIC_URL?: string } = {},
  user?: TestContext['user'],
) {
  const context: TestContext = {
    db: fixture.db,
    env: {
      NPM_REGISTRY_PUBLIC_URL: 'https://registry.example.com',
      DOCKER_REGISTRY_PUBLIC_URL: '',
      ...env,
    },
  };
  if (user !== undefined) {
    context.user = user;
  }

  return runTest(getDockerRegistryGuideConfigHandler(), context);
}

describe('docker registry guide function', () => {
  it('returns an explicit Docker registry URL when configured', async () => {
    await expect(
      getDockerRegistryGuideConfig({ DOCKER_REGISTRY_PUBLIC_URL: 'https://docker.example.com/' }),
    ).resolves.toEqual({
      registryUrl: 'https://docker.example.com',
      isRegistryUrlConfigured: true,
    });
  });

  it('derives the Docker registry URL from the npm registry domain', async () => {
    await expect(getDockerRegistryGuideConfig()).resolves.toEqual({
      registryUrl: 'https://docker.example.com',
      isRegistryUrlConfigured: false,
    });
  });

  it('renders an empty fallback when public registry URL bindings are absent', async () => {
    await expect(getDockerRegistryGuideConfig({ NPM_REGISTRY_PUBLIC_URL: '' })).resolves.toEqual({
      registryUrl: '',
      isRegistryUrlConfigured: false,
    });
  });

  it('sends the response with cache-control no-store', async () => {
    const headers = await runTest(
      getDockerRegistryGuideConfigHandler().pipe(
        Effect.andThen(RecordedHeaders.use((recorded) => Effect.succeed(recorded.headers))),
      ),
      { db: fixture.db },
    );
    expect(headers.get('cache-control')).toBe('no-store');
  });

  it('redirects anonymous requests to login before setting any header', async () => {
    await expect(getDockerRegistryGuideConfig({}, null)).rejects.toMatchObject({
      options: { to: '/login' },
    });

    const { outcome, headers } = await runRaw(
      Effect.gen(function* () {
        const result = yield* Effect.exit(getDockerRegistryGuideConfigHandler());
        return { outcome: result, headers: (yield* RecordedHeaders).headers };
      }),
      testLayer({ db: fixture.db, user: null }),
    );
    expect(Exit.isFailure(outcome)).toBe(true);
    expect([...headers.keys()]).toEqual([]);
  });
});
