import { hashTokenSecret, maskTokenSecret, tokenPrefixForSecret } from '@tarlane/credentials';
import { MAX_GRANTS_PER_WORKLOAD, MAX_WORKLOADS } from '@tarlane/trusted-publishing';
import { applyD1Migrations } from 'cloudflare:test';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { testEnv } from '../../test/env.ts';
import { randomAlphanumeric } from '../../test/oidc.ts';
import { fetchWithRegistryAuthDisabled, seedRegistryTokenOwner } from '../../test/registry-auth.ts';

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') {
    return input;
  }

  return 'url' in input ? input.url : input.href;
}

function spyFirstBatch(beforeBatch: () => Promise<void>) {
  let pending = true;
  const originalBatch = testEnv.DB.batch.bind(testEnv.DB);
  const spy = vi.spyOn(testEnv.DB, 'batch').mockImplementation(async (statements) => {
    if (pending) {
      pending = false;
      await beforeBatch();
    }

    return originalBatch(statements);
  });
  return {
    wasTriggered: () => !pending,
    restore: () => {
      spy.mockRestore();
    },
  };
}

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  // Filler workloads would otherwise hold the installation at its limit for later tests.
  await testEnv.DB.prepare("DELETE FROM workloads WHERE id LIKE 'wl_fill%'").run();
});

/**
 * Seeds an admin registry token and returns its secret.
 */
async function seedToken(): Promise<string> {
  const id = crypto.randomUUID();
  const secret = `fnt_${id.replaceAll('-', '')}`;
  const tokenId = `token-${id}`;
  const ownerUserId = await seedRegistryTokenOwner(testEnv, tokenId);
  await testEnv.DB.prepare(
    `INSERT INTO npm_tokens (id, name, token_prefix, token_hash, token_mask, owner_user_id, kind, can_publish)
     VALUES (?, 'limits', ?, ?, ?, ?, 'admin', 1)`,
  )
    .bind(
      tokenId,
      tokenPrefixForSecret(secret),
      await hashTokenSecret(secret),
      maskTokenSecret(secret),
      ownerUserId,
    )
    .run();
  return secret;
}

/**
 * Seeds a public package and returns its name.
 */
async function seedPackage(): Promise<string> {
  const packageName = `pkg-limit-${crypto.randomUUID()}`;
  await testEnv.DB.prepare(
    'INSERT INTO npm_packages (name, normalized_name, visibility) VALUES (?, ?, ?)',
  )
    .bind(packageName, packageName, 'public')
    .run();
  return packageName;
}

/**
 * Posts trusted publisher configurations for a package.
 */
function configure(packageName: string, token: string, body: unknown): Promise<Response> {
  return fetchWithRegistryAuthDisabled(
    testEnv,
    `/-/package/${encodeURIComponent(packageName)}/trust`,
    {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    },
  );
}

/**
 * GitHub configuration for a repository no other test uses.
 */
function githubConfig() {
  return {
    type: 'github',
    claims: {
      repository: `acme/limit-${randomAlphanumeric(8).toLowerCase()}`,
      environment: 'production',
    },
  };
}

describe('npm trust capacity limits', () => {
  it.each(['insert', 'update', 'duplicate'] as const)(
    're-plans a grant %s when the reused workload changes identity',
    async (operation) => {
      const config = githubConfig();
      vi.stubGlobal(
        'fetch',
        vi.fn<typeof fetch>(async () => Response.json({ id: 161, owner: { id: 162 } })),
      );
      const token = await seedToken();
      const packageName = await seedPackage();
      const oldWorkloadId = await seedFullWorkload(config, {
        ownerId: '162',
        subjectId: '161',
        grants: 0,
      });
      if (operation !== 'insert') {
        await testEnv.DB.prepare(
          `INSERT INTO npm_workload_grants (id, workload_id, package_name, permission, allow_publish, allow_stage)
           VALUES (?, ?, ?, 'publish', 1, 1)`,
        )
          .bind(`old-${packageName}`, oldWorkloadId, packageName)
          .run();
      }

      const hook = spyFirstBatch(async () => {
        await testEnv.DB.prepare('UPDATE workloads SET claims_json = ? WHERE id = ?')
          .bind(JSON.stringify({ ...config.claims, environment: 'preview' }), oldWorkloadId)
          .run();
      });
      const requested =
        operation === 'update' ? { ...config, permissions: ['createStagedPackage'] } : config;
      const result = await configure(packageName, token, [requested]);
      hook.restore();
      expect(result.status).toBe(200);
      expect(hook.wasTriggered()).toBe(true);
      const created = await testEnv.DB.prepare(
        `SELECT w.claims_json AS claims, g.allow_publish AS allowPublish
         FROM npm_workload_grants g INNER JOIN workloads w ON w.id = g.workload_id
         WHERE g.package_name = ? AND w.id <> ?`,
      )
        .bind(packageName, oldWorkloadId)
        .first();
      expect(created).toEqual({
        claims: JSON.stringify(config.claims),
        allowPublish: operation === 'update' ? 0 : 1,
      });
      expect(await grantsOfWorkload(oldWorkloadId)).toBe(operation === 'insert' ? 0 : 1);
    },
  );

  it('refuses a stale publisher edit after a downgrade and replacement fill the slot', async () => {
    const config = githubConfig();
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => Response.json({ id: 91, owner: { id: 92 } })),
    );
    const token = await seedToken();
    const packageName = await seedPackage();
    const created = await configure(packageName, token, [config]);
    expect(created.status).toBe(200);
    const grant = await testEnv.DB.prepare(
      'SELECT id FROM npm_workload_grants WHERE package_name = ?',
    )
      .bind(packageName)
      .first<{ id: string }>();
    expect(grant).not.toBeNull();
    const publisherLimit = 10;
    await Promise.all(
      Array.from({ length: publisherLimit }, (_, offset) => offset + 1).map(async (index) => {
        const workloadId = await seedFullWorkload(githubConfig(), {
          ownerId: '92',
          subjectId: `filler-${index}`,
          grants: 0,
        });
        if (index < publisherLimit) {
          await testEnv.DB.prepare(`INSERT INTO npm_workload_grants (id, workload_id, package_name, permission, allow_publish)
            VALUES (?, ?, ?, 'publish', 1)`)
            .bind(`${packageName}-${index}`, workloadId, packageName)
            .run();
        } else {
          await testEnv.DB.prepare(`INSERT INTO npm_workload_grants (id, workload_id, package_name, permission)
            VALUES (?, ?, ?, 'read')`)
            .bind(`${packageName}-replacement`, workloadId, packageName)
            .run();
        }
      }),
    );

    const auditBefore = await auditRowsFor(packageName);
    const hook = spyFirstBatch(async () => {
      await testEnv.DB.prepare(
        "UPDATE npm_workload_grants SET permission = 'read', allow_publish = 0, allow_stage = 0, allow_dist_tag = 0 WHERE id = ?",
      )
        .bind(grant?.id)
        .run();
      await testEnv.DB.prepare(
        "UPDATE npm_workload_grants SET permission = 'publish', allow_publish = 1 WHERE id = ?",
      )
        .bind(`${packageName}-replacement`)
        .run();
    });
    const refused = await configure(packageName, token, [
      { ...config, permissions: ['createStagedPackage'] },
    ]);
    hook.restore();
    expect(hook.wasTriggered()).toBe(true);
    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toMatchObject({
      code: 'E_TRUST_INVALID',
      error: expect.stringContaining('at most 10 trusted publishers'),
    });
    expect(
      await testEnv.DB.prepare(
        "SELECT count(*) AS n FROM npm_workload_grants WHERE package_name = ? AND permission = 'publish'",
      )
        .bind(packageName)
        .first(),
    ).toEqual({ n: publisherLimit });
    expect(
      await testEnv.DB.prepare('SELECT permission FROM npm_workload_grants WHERE id = ?')
        .bind(grant?.id)
        .first(),
    ).toEqual({ permission: 'read' });
    expect(await auditRowsFor(packageName)).toBe(auditBefore);
  });

  it('refuses a grant on a workload that already holds the dashboard maximum', async () => {
    const config = githubConfig();
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => Response.json({ id: 41, owner: { id: 42 } })),
    );
    const token = await seedToken();
    const first = await seedPackage();
    const created = await configure(first, token, [config]);
    const workloadId = (
      await testEnv.DB.prepare(
        'SELECT workload_id AS id FROM npm_workload_grants WHERE package_name = ?',
      )
        .bind(first)
        .first<{ id: string }>()
    )?.id;
    // Fill the workload up to the maximum with read grants on fresh packages.
    await testEnv.DB.prepare(
      `INSERT INTO npm_packages (name, normalized_name, visibility)
       WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       SELECT 'fill-pkg-' || i, 'fill-pkg-' || i, 'public' FROM n`,
    )
      .bind(MAX_GRANTS_PER_WORKLOAD - 1)
      .run();
    await testEnv.DB.prepare(
      `INSERT INTO npm_workload_grants (id, workload_id, package_name, permission)
       WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       SELECT 'wg_fill' || i, ?, 'fill-pkg-' || i, 'read' FROM n`,
    )
      .bind(MAX_GRANTS_PER_WORKLOAD - 1, workloadId)
      .run();
    const second = await seedPackage();
    const refused = await configure(second, token, [config]);

    expect(created.status).toBe(200);
    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toMatchObject({ code: 'E_TRUST_INVALID' });
    const grants = await testEnv.DB.prepare(
      'SELECT count(*) AS n FROM npm_workload_grants WHERE workload_id = ?',
    )
      .bind(workloadId)
      .first<{ n: number }>();
    expect(grants?.n).toBe(MAX_GRANTS_PER_WORKLOAD);
  });

  it('refuses a new workload once the installation has the dashboard maximum', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => Response.json({ id: 51, owner: { id: 52 } })),
    );
    const token = await seedToken();
    const packageName = await seedPackage();
    await testEnv.DB.prepare(
      `INSERT INTO workloads (id, name, provider, claims_json, subject_owner_id, subject_id, audience)
       WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       SELECT 'wl_fill' || i, 'Filler ' || i, 'github', '{"repository":"fill/repo"}', 'o', 'f' || i, 'fill-aud' FROM n`,
    )
      .bind(MAX_WORKLOADS - ((await workloadCount()) ?? 0))
      .run();

    const refused = await configure(packageName, token, [githubConfig()]);

    expect(await workloadCount()).toBe(MAX_WORKLOADS);
    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toMatchObject({ code: 'E_TRUST_INVALID' });
    const grants = await testEnv.DB.prepare(
      'SELECT count(*) AS n FROM npm_workload_grants WHERE package_name = ?',
    )
      .bind(packageName)
      .first<{ n: number }>();
    expect(grants?.n).toBe(0);
  });

  it('refuses a workload when another request fills the installation after planning', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => Response.json({ id: 101, owner: { id: 102 } })),
    );
    const token = await seedToken();
    const packageName = await seedPackage();
    await fillWorkloadsTo(MAX_WORKLOADS - 1);
    const hook = spyFirstBatch(() => fillWorkloadsTo(MAX_WORKLOADS));
    const refused = await configure(packageName, token, [githubConfig()]);
    hook.restore();
    expect(hook.wasTriggered()).toBe(true);
    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toMatchObject({
      code: 'E_TRUST_INVALID',
      error: expect.stringContaining(`at most ${MAX_WORKLOADS} workloads`),
    });
    expect(await workloadCount()).toBe(MAX_WORKLOADS);
    expect(await grantsOnPackage(packageName)).toBe(0);
    expect(await auditRowsFor(packageName)).toBe(0);
  });

  it('writes nothing when a later configuration of the request hits the grant limit of its workload', async () => {
    const fresh = githubConfig();
    const full = githubConfig();
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) =>
        requestUrl(input).endsWith(full.claims.repository)
          ? Response.json({ id: 61, owner: { id: 62 } })
          : Response.json({ id: 63, owner: { id: 64 } }),
      ),
    );
    const token = await seedToken();
    const workloadId = await seedFullWorkload(full, { ownerId: '62', subjectId: '61' });
    const packageName = await seedPackage();
    const workloadsBefore = await workloadCount();

    const refused = await configure(packageName, token, [fresh, full]);
    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toMatchObject({
      code: 'E_TRUST_INVALID',
      error: expect.stringContaining(`at most ${MAX_GRANTS_PER_WORKLOAD} grants`),
    });
    expect(await workloadCount()).toBe(workloadsBefore);
    await expect(grantsOnPackage(packageName)).resolves.toBe(0);
    await expect(grantsOfWorkload(workloadId)).resolves.toBe(MAX_GRANTS_PER_WORKLOAD);
    await expect(auditRowsFor(packageName)).resolves.toBe(0);
  });

  it('writes nothing when two new identities would exceed the workload limit by one', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => Response.json({ id: 71, owner: { id: 72 } })),
    );
    const token = await seedToken();
    const packageName = await seedPackage();
    await fillWorkloadsTo(MAX_WORKLOADS - 1);

    const refused = await configure(packageName, token, [githubConfig(), githubConfig()]);
    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toMatchObject({
      code: 'E_TRUST_INVALID',
      error: expect.stringContaining(`at most ${MAX_WORKLOADS} workloads`),
    });
    expect(await workloadCount()).toBe(MAX_WORKLOADS - 1);
    await expect(grantsOnPackage(packageName)).resolves.toBe(0);
    await expect(auditRowsFor(packageName)).resolves.toBe(0);
  });

  it('rolls the whole request back when a concurrent request fills a workload between planning and writing', async () => {
    const fresh = githubConfig();
    const shared = githubConfig();
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) =>
        requestUrl(input).endsWith(shared.claims.repository)
          ? Response.json({ id: 81, owner: { id: 82 } })
          : Response.json({ id: 83, owner: { id: 84 } }),
      ),
    );
    const token = await seedToken();
    const workloadId = await seedFullWorkload(shared, {
      ownerId: '82',
      subjectId: '81',
      grants: 0,
    });
    const packageName = await seedPackage();
    const workloadsBefore = await workloadCount();
    // The competing grants land after this request planned (the workload had
    // room) and right before its write batch, so only the guard can refuse.
    const hook = spyFirstBatch(() => fillGrants(workloadId, MAX_GRANTS_PER_WORKLOAD));
    const refused = await configure(packageName, token, [fresh, shared]);
    hook.restore();

    expect(hook.wasTriggered()).toBe(true);
    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toMatchObject({
      code: 'E_TRUST_INVALID',
      error: expect.stringContaining(`at most ${MAX_GRANTS_PER_WORKLOAD} grants`),
    });
    expect(await workloadCount()).toBe(workloadsBefore);
    await expect(grantsOnPackage(packageName)).resolves.toBe(0);
    await expect(grantsOfWorkload(workloadId)).resolves.toBe(MAX_GRANTS_PER_WORKLOAD);
    await expect(auditRowsFor(packageName)).resolves.toBe(0);
  });
});

/**
 * Seeds an `npm_trust` workload for a configuration and fills it with read grants on fresh packages
 * (the maximum by default). Returns its id.
 */
async function seedFullWorkload(
  config: ReturnType<typeof githubConfig>,
  ids: { ownerId: string; subjectId: string; grants?: number },
): Promise<string> {
  const workloadId = `wl_${randomAlphanumeric(21)}`;
  await testEnv.DB.prepare(
    `INSERT INTO workloads (id, name, provider, claims_json, subject_owner_id, subject_id, audience, origin)
     VALUES (?, 'Full', 'github', ?, ?, ?, ?, 'npm_trust')`,
  )
    .bind(
      workloadId,
      JSON.stringify(config.claims),
      ids.ownerId,
      ids.subjectId,
      testEnv.OIDC_AUDIENCE,
    )
    .run();
  await fillGrants(workloadId, ids.grants ?? MAX_GRANTS_PER_WORKLOAD);
  return workloadId;
}

/**
 * Adds read grants on fresh packages until a workload holds `total` grants.
 */
async function fillGrants(workloadId: string, total: number): Promise<void> {
  const missing = total - (await grantsOfWorkload(workloadId));
  if (missing <= 0) {
    return;
  }

  const prefix = `fill-${randomAlphanumeric(10).toLowerCase()}-`;
  await testEnv.DB.prepare(
    `INSERT INTO npm_packages (name, normalized_name, visibility)
     WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     SELECT ? || i, ? || i, 'public' FROM n`,
  )
    .bind(missing, prefix, prefix)
    .run();
  await testEnv.DB.prepare(
    `INSERT INTO npm_workload_grants (id, workload_id, package_name, permission)
     WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     SELECT 'wg_' || ? || i, ?, ? || i, 'read' FROM n`,
  )
    .bind(missing, prefix, workloadId, prefix)
    .run();
}

/**
 * Adds filler workloads until the installation has `total`.
 */
async function fillWorkloadsTo(total: number): Promise<void> {
  const missing = total - ((await workloadCount()) ?? 0);
  if (missing <= 0) {
    return;
  }

  const prefix = randomAlphanumeric(8);
  await testEnv.DB.prepare(
    `INSERT INTO workloads (id, name, provider, claims_json, subject_owner_id, subject_id, audience)
     WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     SELECT 'wl_fill' || ? || i, 'Filler ' || i, 'github', '{"repository":"fill/repo"}', 'o', ? || i, 'fill-aud' FROM n`,
  )
    .bind(missing, prefix, `f${prefix}`)
    .run();
}

/**
 * Number of grants on a package.
 */
async function grantsOnPackage(packageName: string): Promise<number> {
  const row = await testEnv.DB.prepare(
    'SELECT count(*) AS n FROM npm_workload_grants WHERE package_name = ?',
  )
    .bind(packageName)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * Number of grants a workload holds.
 */
async function grantsOfWorkload(workloadId: string): Promise<number> {
  const row = await testEnv.DB.prepare(
    'SELECT count(*) AS n FROM npm_workload_grants WHERE workload_id = ?',
  )
    .bind(workloadId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * Number of audit rows naming a package (grant and workload events of `npm trust`).
 */
async function auditRowsFor(packageName: string): Promise<number> {
  const row = await testEnv.DB.prepare(
    "SELECT count(*) AS n FROM audit_logs WHERE artifact_name = ? OR json_extract(payload_json, '$.packageName') = ?",
  )
    .bind(packageName, packageName)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * Number of workloads in the database.
 */
async function workloadCount(): Promise<number | undefined> {
  return (await testEnv.DB.prepare('SELECT count(*) AS n FROM workloads').first<{ n: number }>())
    ?.n;
}
