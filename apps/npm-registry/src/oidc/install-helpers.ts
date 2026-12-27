import { npmWorkloadGrants, organizations } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { Effect, Schema } from 'effect';

import type { MatchedWorkload, OidcSessionScope } from './workloads.ts';

/**
 * Matches the slashes at the end of a URL.
 */
const TRAILING_SLASHES_PATTERN = /\/+$/;

/**
 * Unverified, client-reported build context stored for audit only.
 */
export type InstallClientMetadata = {
  /**
   * Deployment id from `X-Tarlane-Deployment-Id`.
   */
  deploymentId: string | null;

  /**
   * Commit SHA from `X-Tarlane-Git-Sha`.
   */
  gitSha: string | null;
};

/**
 * Persisted shape of `client_metadata_json`, omitting absent fields.
 */
export type StoredClientMetadata = {
  /**
   * Optional client-reported deployment id.
   */
  deploymentId?: string;

  /**
   * Optional client-reported git SHA.
   */
  gitSha?: string;
};

/**
 * Loads every grant of the matched workloads as deduplicated read scopes: package grants as
 * `package` rows, grants on active organizations as `scope` rows. Grants on archived organizations
 * are skipped.
 */
export const loadInstallScopes = Effect.fnUntraced(function* (workloadIds: ReadonlyArray<string>) {
  const database = yield* Database;
  const scopes = new Map<string, OidcSessionScope>();
  for (const ids of Sql.chunk(workloadIds)) {
    const rows = yield* database.query('workloadGrants.forInstall', (db) =>
      Sql.rows(
        {
          packageName: npmWorkloadGrants.fields.packageName,
          organizationScope: Schema.NullOr(organizations.fields.scope),
        },
        db`SELECT "npm_workload_grants"."package_name" AS "packageName", "npm_organizations"."scope" AS "organizationScope"
FROM "npm_workload_grants"
LEFT JOIN "npm_organizations" ON "npm_organizations"."id" = "npm_workload_grants"."organization_id"
WHERE (("npm_workload_grants"."workload_id" IN ${Sql.list(ids)}) AND ((("npm_workload_grants"."package_name" IS NOT NULL) OR ("npm_organizations"."status" = ${'active'}))))
ORDER BY "npm_workload_grants"."created_at", "npm_workload_grants"."id"`,
      ),
    );
    for (const row of rows) {
      let scope: OidcSessionScope | null = null;
      if (row.packageName !== null) {
        scope = { entity: 'package', action: 'read', target: row.packageName };
      } else if (row.organizationScope !== null) {
        scope = { entity: 'scope', action: 'read', target: row.organizationScope };
      }

      if (scope !== null) {
        scopes.set(`${scope.entity}\0${scope.target}`, scope);
      }
    }
  }

  return [...scopes.values()];
});

/**
 * Shortest read token lifetime among the matched workloads.
 */
export function shortestTtl(matched: ReadonlyArray<MatchedWorkload>): number {
  return Math.min(...matched.map((workload) => workload.readTokenTtlSeconds));
}

/**
 * Names an install token after its first workload, counting the others.
 */
export function installTokenName(matched: ReadonlyArray<MatchedWorkload>): string {
  const [first] = matched;
  const others = matched.length - 1;
  const more = others > 0 ? ` and ${others} more` : '';
  return `OIDC install session for ${first?.name ?? 'workload'}${more}`;
}

/**
 * Client metadata as stored in `client_metadata_json`, without empty fields.
 */
export function clientMetadataRecord(metadata: InstallClientMetadata): StoredClientMetadata {
  const record: StoredClientMetadata = {};
  if (metadata.deploymentId !== null) {
    record.deploymentId = metadata.deploymentId;
  }

  if (metadata.gitSha !== null) {
    record.gitSha = metadata.gitSha;
  }

  return record;
}

/**
 * Normalizes a registry URL to end with exactly one slash.
 */
export function registryUrlWithSlash(url: string): string {
  return `${url.replace(TRAILING_SLASHES_PATTERN, '')}/`;
}
