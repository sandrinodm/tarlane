import { beforeAll, describe, expect, it } from 'vitest';

import { applyDockerTestMigrations, seedDockerCredential, testEnv } from '../test/docker-auth.ts';
import { runDocker } from '../test/run.ts';
import { grantedAccessForScopes, parseScope, scopeString } from './scopes.ts';

describe('Docker auth scopes', () => {
  beforeAll(applyDockerTestMigrations);

  it('formats and parses Docker repository scopes', () => {
    expect(scopeString('team/api', ['pull'])).toBe('repository:team/api:pull');
    expect(scopeString('team/api', ['pull', 'push'])).toBe('repository:team/api:pull,push');
    expect(parseScope('repository:team/api:pull,push')).toEqual({
      type: 'repository',
      name: 'team/api',
      actions: ['pull', 'push'],
    });
    expect(parseScope('registry:catalog:*')).toEqual({
      type: 'registry',
      name: 'catalog',
      actions: ['*'],
    });
    expect(parseScope('repository:Team/API:pull')).toBeNull();
  });

  it('intersects requested repository scopes with credential grants', async () => {
    const credential = await seedDockerCredential('docker-scopes-intersection', {
      scopes: [
        { action: 'pull', target: 'team/api' },
        { action: 'push', target: 'team/api' },
        { action: 'catalog', entity: 'registry', target: 'catalog' },
      ],
    });
    await expect(
      runDocker(
        testEnv,
        grantedAccessForScopes(credential.id, [
          'repository:team/api:pull,push,delete',
          'repository:team/other:pull',
          'registry:catalog:*',
        ]),
      ),
    ).resolves.toEqual([
      { type: 'repository', name: 'team/api', actions: ['pull', 'push'] },
      { type: 'registry', name: 'catalog', actions: ['*'] },
    ]);
  });

  it('expands a repository wildcard to the actions the grants cover', async () => {
    expect(parseScope('repository:team/api:*')?.actions).toEqual(['pull', 'push', 'delete']);
    const credential = await seedDockerCredential('scope-star', {
      scopes: [{ action: 'pull', target: 'team/api' }],
    });
    await expect(
      runDocker(testEnv, grantedAccessForScopes(credential.id, ['repository:team/api:*'])),
    ).resolves.toEqual([{ type: 'repository', name: 'team/api', actions: ['pull'] }]);
  });

  it('treats admin credentials and wildcard grants as broad access', async () => {
    const admin = await seedDockerCredential('docker-scopes-admin', { kind: 'admin' });
    const wildcard = await seedDockerCredential('docker-scopes-wildcard', {
      scopes: [{ action: 'pull', target: '*' }],
    });

    await expect(
      runDocker(
        testEnv,
        grantedAccessForScopes(admin.id, ['repository:team/api:pull,push,delete']),
      ),
    ).resolves.toEqual([
      { type: 'repository', name: 'team/api', actions: ['pull', 'push', 'delete'] },
    ]);
    await expect(
      runDocker(testEnv, grantedAccessForScopes(wildcard.id, ['repository:team/api:pull,push'])),
    ).resolves.toEqual([{ type: 'repository', name: 'team/api', actions: ['pull'] }]);
  });

  it('deduplicates repeated scope actions and rejects excessive action token lists', async () => {
    expect(parseScope('repository:team/api:pull,pull,push,pull')).toEqual({
      type: 'repository',
      name: 'team/api',
      actions: ['pull', 'push'],
    });
    expect(parseScope(`repository:team/api:${Array(20).fill('pull').join(',')}`)).toBeNull();
    expect(parseScope(`repository:team/api:${','.repeat(20)}pull`)).toBeNull();

    const credential = await seedDockerCredential('docker-scopes-dedup', {
      scopes: [
        { action: 'pull', target: 'team/api' },
        { action: 'push', target: 'team/api' },
      ],
    });
    await expect(
      runDocker(
        testEnv,
        grantedAccessForScopes(credential.id, [
          'repository:team/api:pull,pull',
          'repository:team/api:pull,push,push',
        ]),
      ),
    ).resolves.toEqual([{ type: 'repository', name: 'team/api', actions: ['pull', 'push'] }]);
  });
});
