import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import { applySchemaMigrations, db, seedUser, uniqueName } from '../../../test/test-utils.ts';
import { dockerCredentialScopes } from './index.ts';

describe('docker credential scopes schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the docker credential scopes table', () => {
    expect(dockerCredentialScopes.tableName).toBe('docker_credential_scopes');
  });

  it('uses credential, entity, action, and target as the primary key', async () => {
    const user = await seedUser();
    const credentialId = uniqueName('scoped-docker-credential');
    await runSql(
      db()`INSERT INTO "docker_credentials" ${db().insert({
        id: credentialId,
        name: 'Scoped docker credential',
        tokenPrefix: `prefix-${credentialId}`,
        tokenHash: `hash-${credentialId}`,
        tokenMask: `mask-${credentialId}`,
        ownerUserId: user.id,
      })}`,
    );

    const scope = {
      credentialId,
      entity: 'repository' as const,
      action: 'pull' as const,
      target: 'team/api',
    };
    await runSql(db()`INSERT INTO "docker_credential_scopes" ${db().insert(scope)}`);

    await expect(
      runSql(db()`INSERT INTO "docker_credential_scopes" ${db().insert(scope)}`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(
        db()`INSERT INTO "docker_credential_scopes" ${db().insert({ ...scope, action: 'push' })}`,
      ),
    ).resolves.toBeDefined();

    await expect(
      runSql(
        db()`INSERT INTO "docker_credential_scopes" ${db().insert({ ...scope, action: 'delete' })}`,
      ),
    ).resolves.toBeDefined();
  });
});
