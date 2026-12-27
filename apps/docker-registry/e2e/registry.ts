import type { TestHarnessOptions } from 'wrangler';

import {
  generateTokenSecret,
  hashTokenSecret,
  maskTokenSecret,
  tokenPrefixForSecret,
} from '@tarlane/credentials';
import { compatibility, dockerLimits } from '@tarlane/workers/defaults';
import { resolve } from 'node:path';
import { createTestHarness } from 'wrangler';

/**
 * The Docker registry Worker running locally, for clients that need a real HTTP endpoint.
 */
export type LocalRegistry = {
  /**
   * Base URL the Worker listens on.
   */
  url: string;

  /**
   * Host and port, as Docker clients name the registry.
   */
  host: string;

  /**
   * Secret of a credential that may pull, push, delete and list the catalog.
   */
  password: string;

  /**
   * Stops the Worker and removes its D1 and R2 state.
   */
  close: () => Promise<void>;
};

/**
 * Starts the registry Worker with deletes enabled, empty storage and one all-access credential.
 */
export async function startRegistry(): Promise<LocalRegistry> {
  const harness = createTestHarness(workerOptions('127.0.0.1'));
  try {
    const { url } = await harness.listen();
    // The registry names its own address in auth challenges, and the port is known only now.
    await harness.update(workerOptions(url.host));
    const worker = harness.getWorker<{ DB: D1Database }>();
    await worker.applyD1Migrations('DB');
    const { DB } = await worker.getEnv();
    return {
      url: url.origin,
      host: url.host,
      password: await seedCredential(DB),
      close: () => harness.close(),
    };
  } catch (error) {
    await harness.close();
    throw error;
  }
}

/**
 * Worker configuration for a registry reachable at `host`. Deployments are described by
 * `apps/cli/src/stack/stack.ts`.
 */
function workerOptions(host: string): TestHarnessOptions {
  return {
    root: resolve(import.meta.dirname, '..'),
    workers: [
      {
        config: {
          name: 'tarlane-docker-registry-e2e',
          main: 'src/index.ts',
          compatibility_date: compatibility.date,
          compatibility_flags: [...compatibility.flags],
          vars: {
            ...dockerLimits,
            DOCKER_REGISTRY_PUBLIC_URL: `http://${host}`,
            DOCKER_REGISTRY_SERVICE: host,
            DOCKER_REQUIRE_AUTH: 'true',
            DOCKER_ENABLE_DELETE: 'true',
          },
          d1_databases: [
            {
              binding: 'DB',
              database_name: 'tarlane-registry-e2e',
              database_id: 'tarlane-registry-e2e',
              migrations_dir: '../../packages/db/src/migrations',
            },
          ],
          r2_buckets: [{ binding: 'BUCKET', bucket_name: 'tarlane-registry-e2e' }],
        },
      },
    ],
  };
}

/**
 * Seeds a credential with every repository and catalog grant and returns its secret. An
 * administrator owns it, because credentials without an owner cannot push.
 */
async function seedCredential(db: D1Database): Promise<string> {
  const secret = generateTokenSecret('dck');
  await db.batch([
    db.prepare("INSERT INTO users (id, email, role) VALUES ('e2e', 'e2e@local.invalid', 'admin')"),
    db
      .prepare(
        `
          INSERT INTO docker_credentials
            (id, name, kind, token_prefix, token_hash, token_mask, cidr_whitelist_json, owner_user_id)
          VALUES ('e2e', 'End-to-end tests', 'temporary', ?, ?, ?, '[]', 'e2e')
        `,
      )
      .bind(tokenPrefixForSecret(secret), await hashTokenSecret(secret), maskTokenSecret(secret)),
    db.prepare(`
      INSERT INTO docker_credential_scopes (credential_id, entity, action, target)
      VALUES
        ('e2e', 'repository', 'pull', '*'),
        ('e2e', 'repository', 'push', '*'),
        ('e2e', 'repository', 'delete', '*'),
        ('e2e', 'registry', 'catalog', 'catalog')
    `),
  ]);
  return secret;
}
