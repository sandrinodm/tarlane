import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import { applySchemaMigrations, db, seedUser, uniqueName } from '../../../test/test-utils.ts';
import { dockerBearerSessions } from './index.ts';

describe('docker bearer sessions schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the docker bearer sessions table', () => {
    expect(dockerBearerSessions.tableName).toBe('docker_bearer_sessions');
  });

  it('stores session expiry and cascades when the source credential is deleted', async () => {
    const user = await seedUser();
    const credentialId = uniqueName('bearer-source-credential');
    await runSql(
      db()`INSERT INTO "docker_credentials" ${db().insert({
        id: credentialId,
        name: 'Bearer source',
        tokenPrefix: `prefix-${credentialId}`,
        tokenHash: `hash-${credentialId}`,
        tokenMask: `mask-${credentialId}`,
        ownerUserId: user.id,
      })}`,
    );

    const sessionId = uniqueName('docker-bearer-session');
    await runSql(
      db()`INSERT INTO "docker_bearer_sessions" ${db().insert({
        id: sessionId,
        credentialId,
        tokenPrefix: `bearer-${sessionId.slice(0, 8)}`,
        tokenHash: `hash-${sessionId}`,
        tokenMask: `bearer-${sessionId.slice(0, 4)}...`,
        accessJson: JSON.stringify([{ type: 'repository', name: 'team/api', actions: ['pull'] }]),
        expiresAt: 1_800_000_000,
      })}`,
    );

    const stored = await runSql(
      Sql.first(
        {
          expiresAt: dockerBearerSessions.fields.expiresAt,
          accessJson: dockerBearerSessions.fields.accessJson,
        },
        db()`SELECT "docker_bearer_sessions"."expires_at" AS "expiresAt", "docker_bearer_sessions"."access_json" AS "accessJson"
FROM "docker_bearer_sessions"
WHERE "docker_bearer_sessions"."id" = ${sessionId}`,
      ),
    );
    expect(stored).toMatchObject({
      expiresAt: 1_800_000_000,
      accessJson: JSON.stringify([{ type: 'repository', name: 'team/api', actions: ['pull'] }]),
    });

    await runSql(db()`DELETE FROM "docker_credentials"
WHERE "docker_credentials"."id" = ${credentialId}`);

    const deleted = await runSql(
      Sql.first(
        { id: dockerBearerSessions.fields.id },
        db()`SELECT "docker_bearer_sessions"."id"
FROM "docker_bearer_sessions"
WHERE "docker_bearer_sessions"."id" = ${sessionId}`,
      ),
    );
    expect(deleted).toBeUndefined();
  });
});
