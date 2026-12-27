import { npmWorkloadGrants } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect } from 'effect';

/**
 * Package write actions a publish session can receive.
 */
export type PublishAction = 'publish' | 'stage' | 'dist_tag';

/**
 * Publish grant that authorizes a matched workload on the requested package.
 */
export type MatchedPublishGrant = {
  /**
   * Grant id (`wg_…`, or the `tp_…`/UUID id of a migrated trusted publisher).
   */
  id: string;

  /**
   * Workload holding the grant.
   */
  workloadId: string;

  /**
   * Whether the grant allows direct publish.
   */
  allowPublish: number;

  /**
   * Whether the grant allows staged publish.
   */
  allowStage: number;

  /**
   * Whether the grant allows dist-tag changes.
   */
  allowDistTag: number;
};

/**
 * Loads the publish grants of the matched workloads that cover a package: direct package grants,
 * and grants on the package's organization while that organization is active.
 */
export const loadPublishGrants = Effect.fnUntraced(function* (
  workloadIds: ReadonlyArray<string>,
  packageName: string,
  scope: string | null,
) {
  const database = yield* Database;
  const grants: Array<MatchedPublishGrant> = [];
  for (const ids of Sql.chunk(workloadIds)) {
    const rows = yield* database.query('workloadGrants.publishForPackage', (db) =>
      Sql.rows(
        {
          id: npmWorkloadGrants.fields.id,
          workloadId: npmWorkloadGrants.fields.workloadId,
          allowPublish: npmWorkloadGrants.fields.allowPublish,
          allowStage: npmWorkloadGrants.fields.allowStage,
          allowDistTag: npmWorkloadGrants.fields.allowDistTag,
        },
        db`SELECT "npm_workload_grants"."id",
  "npm_workload_grants"."workload_id" AS "workloadId",
  "npm_workload_grants"."allow_publish" AS "allowPublish",
  "npm_workload_grants"."allow_stage" AS "allowStage",
  "npm_workload_grants"."allow_dist_tag" AS "allowDistTag"
FROM "npm_workload_grants"
LEFT JOIN "npm_organizations" ON "npm_organizations"."id" = "npm_workload_grants"."organization_id"
WHERE (("npm_workload_grants"."workload_id" IN ${Sql.list(ids)}) AND ("npm_workload_grants"."permission" = ${'publish'}) AND (${Sql.or(
          sql`"npm_workload_grants"."package_name" = ${packageName}`,
          scope === null
            ? undefined
            : Sql.and(
                sql`"npm_organizations"."scope" = ${scope}`,
                sql`"npm_organizations"."status" = ${'active'}`,
              ),
        )}))
ORDER BY "npm_workload_grants"."created_at", "npm_workload_grants"."id"`,
      ),
    );
    grants.push(...rows);
  }

  return grants;
});

/**
 * Unions the npm action flags of several publish grants, in npm's order.
 */
export function unionActions(grants: ReadonlyArray<MatchedPublishGrant>): Array<PublishAction> {
  const actions: Array<PublishAction> = [];
  if (grants.some((grant) => grant.allowPublish === 1)) {
    actions.push('publish');
  }

  if (grants.some((grant) => grant.allowStage === 1)) {
    actions.push('stage');
  }

  if (grants.some((grant) => grant.allowDistTag === 1)) {
    actions.push('dist_tag');
  }

  return actions;
}
