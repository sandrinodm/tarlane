import { beforeAll, describe, expect, it } from 'vitest';

import { applyDockerTestMigrations, seedDockerCredential, testEnv } from '../test/docker-auth.ts';
import { runDocker } from '../test/run.ts';
import {
  authenticateBearer,
  issueBearerToken,
  MAX_ENDED_BEARER_SESSIONS_PER_CREDENTIAL,
  MAX_LIVE_BEARER_SESSIONS_PER_CREDENTIAL,
} from './bearer.ts';

describe('Docker bearer sessions', () => {
  beforeAll(applyDockerTestMigrations);

  it('issues short-lived opaque bearer tokens and authenticates them', async () => {
    const credential = await seedDockerCredential('docker-bearer-active', {
      scopes: [{ action: 'pull', target: 'team/api' }],
    });
    const issued = await runDocker(
      testEnv,
      issueBearerToken(credential.id, ['repository:team/api:pull']),
    );
    expect(issued.token).toBe(issued.accessToken);
    expect(issued.expiresIn).toBe(900);
    expect(issued.issuedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(issued.access).toEqual([{ type: 'repository', name: 'team/api', actions: ['pull'] }]);
    await expect(
      runDocker(
        testEnv,
        authenticateBearer(`Bearer ${issued.token}`, new Request('http://localhost/v2/')),
      ),
    ).resolves.toMatchObject({
      credentialId: credential.id,
      access: [{ type: 'repository', name: 'team/api', actions: ['pull'] }],
    });
  });

  it('rejects expired bearer sessions and sessions whose source credential is revoked', async () => {
    const expiredCredential = await seedDockerCredential('docker-bearer-expired', {
      scopes: [{ action: 'pull', target: 'team/api' }],
    });
    const revokedCredential = await seedDockerCredential('docker-bearer-revoked-source', {
      scopes: [{ action: 'pull', target: 'team/api' }],
    });
    const expired = await runDocker(
      testEnv,
      issueBearerToken(expiredCredential.id, ['repository:team/api:pull']),
    );
    await testEnv.DB.prepare(
      'UPDATE docker_bearer_sessions SET expires_at = unixepoch() - 1 WHERE credential_id = ?',
    )
      .bind(expiredCredential.id)
      .run();
    const activeThenRevoked = await runDocker(
      testEnv,
      issueBearerToken(revokedCredential.id, ['repository:team/api:pull']),
    );

    await testEnv.DB.prepare('UPDATE docker_credentials SET revoked_at = ? WHERE id = ?')
      .bind(Math.floor(Date.now() / 1000), revokedCredential.id)
      .run();

    await expect(
      runDocker(
        testEnv,
        authenticateBearer(`Bearer ${expired.token}`, new Request('http://localhost/v2/')),
      ),
    ).resolves.toBeNull();
    await expect(
      runDocker(
        testEnv,
        authenticateBearer(
          `Bearer ${activeThenRevoked.token}`,
          new Request('http://localhost/v2/'),
        ),
      ),
    ).resolves.toBeNull();
  });

  it.each(['', 'Basic '])('refuses a token sent with the scheme "%s"', async (scheme) => {
    const credential = await seedDockerCredential(`docker-bearer-scheme-${scheme.length}`);
    const { token } = await runDocker(testEnv, issueBearerToken(credential.id, []));
    const request = new Request('http://localhost/v2/');
    await expect(
      runDocker(testEnv, authenticateBearer(`${scheme}${token}`, request)),
    ).resolves.toBeNull();
  });

  it.each(['0', '-10', 'soon'])('uses the default lifetime when it is set to %s', async (ttl) => {
    const credential = await seedDockerCredential(`docker-bearer-ttl${ttl}`);
    const issued = await runDocker(
      { ...testEnv, DOCKER_BEARER_TTL_SECONDS: ttl },
      issueBearerToken(credential.id, []),
    );
    expect(issued.expiresIn).toBe(900);
  });

  it('keeps live sessions while many others are issued, and drops old ended ones', async () => {
    const credential = await seedDockerCredential('docker-bearer-fleet');
    const { token } = await runDocker(testEnv, issueBearerToken(credential.id, []));
    await seedSessions(credential.id, 'live', 500, 600);
    await seedSessions(credential.id, 'ended', MAX_ENDED_BEARER_SESSIONS_PER_CREDENTIAL + 10, -60);
    await runDocker(testEnv, issueBearerToken(credential.id, []));

    await expect(
      runDocker(
        testEnv,
        authenticateBearer(`Bearer ${token}`, new Request('http://localhost/v2/')),
      ),
    ).resolves.toMatchObject({ credentialId: credential.id });
    await expect(countSessions(credential.id)).resolves.toEqual({
      live: 502,
      ended: MAX_ENDED_BEARER_SESSIONS_PER_CREDENTIAL,
    });
  });

  it('evicts the oldest live sessions past the live cap', async () => {
    const credential = await seedDockerCredential('docker-bearer-cap');
    await seedSessions(credential.id, 'live', MAX_LIVE_BEARER_SESSIONS_PER_CREDENTIAL, 600);
    const { token } = await runDocker(testEnv, issueBearerToken(credential.id, []));

    await expect(countSessions(credential.id)).resolves.toEqual({
      live: MAX_LIVE_BEARER_SESSIONS_PER_CREDENTIAL,
      ended: 0,
    });
    await expect(
      runDocker(
        testEnv,
        authenticateBearer(`Bearer ${token}`, new Request('http://localhost/v2/')),
      ),
    ).resolves.toMatchObject({ credentialId: credential.id });
  });
});

/**
 * Stores `count` sessions for a credential that expire `expiresIn` seconds from now.
 */
async function seedSessions(credentialId: string, name: string, count: number, expiresIn: number) {
  await testEnv.DB.prepare(
    `
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
      INSERT INTO docker_bearer_sessions (
        id, credential_id, token_prefix, token_hash, token_mask, access_json, expires_at, created_at
      )
      SELECT ?2 || '-' || ?3 || '-' || i, ?2, ?2 || ?3 || i, ?2 || ?3 || i, 'dbr_***', '[]',
        unixepoch() + ?4, unixepoch() + ?4 - 900
      FROM n
    `,
  )
    .bind(count, credentialId, name, expiresIn)
    .run();
}

/**
 * Counts the live and the ended sessions stored for a credential.
 */
function countSessions(credentialId: string) {
  return testEnv.DB.prepare(
    `
      SELECT COALESCE(SUM(expires_at > unixepoch()), 0) AS live,
        COALESCE(SUM(expires_at <= unixepoch()), 0) AS ended
      FROM docker_bearer_sessions WHERE credential_id = ?
    `,
  )
    .bind(credentialId)
    .first<{ live: number; ended: number }>();
}
