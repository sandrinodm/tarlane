import type { WebServices } from '@/server/runtime/layer.server.ts';
import type { RegistryManagementFixture } from '@/test/test-utils.ts';

import { createUserTokenHandler } from '@/features/users/operations.server.ts';
import { runTest, runWithLayer, testAdmin, testLayer } from '@/test/runtime.ts';
import { createRegistryManagementFixture, seedRegistryUser } from '@/test/test-utils.ts';
import { Ids } from '@tarlane/crypto';
import { Layer } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { createDockerCredentialHandler } from './docker/operations.server.ts';
import { createTokenHandler } from './npm/operations.server.ts';

const issuance = { issuanceId: 'issue_abcdefghijklmnopqrstu', expiresInDays: 30 };
const npmToken = {
  ...issuance,
  name: 'ci',
  description: '',
  permissions: ['read'],
  scopeType: 'package',
  scopeTarget: '@acme/widget',
};
const userToken = {
  ...issuance,
  userId: 'member-a',
  name: 'ci',
  description: '',
  readonly: true,
  packageTarget: '@acme/widget',
};
const dockerToken = {
  ...issuance,
  name: 'ci',
  description: '',
  repositoryTarget: 'team/api',
  actions: ['pull'],
  catalog: false,
};

const kinds = [
  {
    kind: 'npm token',
    create: () => createTokenHandler(npmToken),
    replay: () => createTokenHandler({ ...npmToken, scopeTarget: '@acme/other' }),
    tokens: 'npm_tokens',
    scopes: 'npm_token_scopes',
  },
  {
    kind: 'personal token of another user',
    create: () => createUserTokenHandler(userToken),
    replay: () => createUserTokenHandler({ ...userToken, packageTarget: '@acme/other' }),
    tokens: 'npm_tokens',
    scopes: 'npm_token_scopes',
  },
  {
    kind: 'Docker credential',
    create: () => createDockerCredentialHandler(dockerToken),
    replay: () => createDockerCredentialHandler({ ...dockerToken, actions: ['pull', 'push'] }),
    tokens: 'docker_credentials',
    scopes: 'docker_credential_scopes',
  },
];

describe('credential issuance', () => {
  let fixture: RegistryManagementFixture;
  const count = (table: string) =>
    fixture.sqliteDb.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n;

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    await seedRegistryUser(fixture.db, testAdmin);
    await seedRegistryUser(fixture.db, {
      id: 'member-a',
      email: 'member@example.com',
      role: 'member',
    });
  });

  afterEach(() => fixture.close());

  describe.each(kinds)('$kind', ({ create, replay, tokens, scopes }) => {
    it('adds nothing to the first credential when its form is sent again', async () => {
      // Real ids, because the test ids would give both requests the same secret.
      const send = (effect: ReturnType<typeof create>) =>
        runWithLayer<unknown, WebServices>(
          effect,
          Layer.merge(testLayer({ db: fixture.db, user: testAdmin }), Ids.layer),
        );
      await send(create());
      await expect(send(replay())).rejects.toThrow('already issued a credential');
      expect([tokens, scopes, 'audit_logs'].map(count)).toEqual([1, 1, 1]);
    });

    it.each([scopes, 'audit_logs'])(
      'stores nothing when writing %s fails, and the same form can be sent again',
      async (table) => {
        const run = () =>
          runTest<{ secret: string }>(create(), { db: fixture.db, user: testAdmin });
        fixture.sqliteDb.exec(
          `CREATE TRIGGER fail_write BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'write'); END`,
        );
        await expect(run()).rejects.toThrow('Reference: unavailable');
        expect([tokens, scopes, 'audit_logs'].map(count)).toEqual([0, 0, 0]);

        fixture.sqliteDb.exec('DROP TRIGGER fail_write');
        expect((await run()).secret).not.toBe('');
        expect([tokens, scopes, 'audit_logs'].map(count)).toEqual([1, 1, 1]);
      },
    );
  });

  it.each(['@acme', '@acme/', 'bad name'])(
    'rejects %j as the package of a personal token',
    async (packageTarget) => {
      await expect(
        runTest(createUserTokenHandler({ ...userToken, packageTarget }), {
          db: fixture.db,
          user: testAdmin,
        }),
      ).rejects.toThrow('Enter a valid package name.');
      expect(count('npm_tokens')).toBe(0);
    },
  );
});
