import type { GrantAuditRow } from '@/server/services/publish-grants.service.ts';
import type { PackageRole } from '@tarlane/db';

import { prefixedId } from '@/server/ids.server.ts';
import { decodeInput } from '@/server/runtime/bridge.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import {
  PUBLISH_GRANT_ARCHIVED_MESSAGE,
  PUBLISH_GRANT_SELF_GRANT_MESSAGE,
  publishGrantConflictMessage,
  PublishGrantError,
} from '@/server/services/publish-grants.service.ts';
import { nowSeconds } from '@/server/utils.server.ts';
import { packages, publishGrants, users } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect } from 'effect';

import type { CreatePublishGrantResult } from './model.ts';

import { assertCanManageGrants, resolveTarget, selectGrants } from './queries.server.ts';
import {
  CreateGrantSchema,
  DeleteGrantSchema,
  getMyPublishGrantsHandler,
  getOrganizationPublishGrantsHandler,
  getPackagePublishGrantsHandler,
  getPublishAccessPermissionsHandler,
  getPublishGrantCandidatesHandler,
  getUserPublishGrantsHandler,
  GrantTargetSchema,
  OrganizationGrantsSchema,
  PackageGrantsSchema,
  UpdateGrantRoleSchema,
  UserGrantsSchema,
} from './reads.server.ts';
import {
  isNpmBatchGuardViolation,
  liveActorSubject,
  runCreatePublishGrantBatch,
  runDeletePublishGrantBatch,
  runUpdatePublishGrantBatch,
} from './writes.server.ts';

export {
  CreateGrantSchema,
  DeleteGrantSchema,
  getMyPublishGrantsHandler,
  getOrganizationPublishGrantsHandler,
  getPackagePublishGrantsHandler,
  getPublishAccessPermissionsHandler,
  getPublishGrantCandidatesHandler,
  getUserPublishGrantsHandler,
  GrantTargetSchema,
  OrganizationGrantsSchema,
  PackageGrantsSchema,
  UpdateGrantRoleSchema,
  UserGrantsSchema,
};

/**
 * Loads the recipient member and verifies the package or organization target exists.
 */
const loadPublishGrantMember = Effect.fnUntraced(function* (
  userId: string,
  target: {
    readonly packageName: string | null;
    readonly organizationId: string | null;
    readonly organizationScope: string | null;
  },
) {
  const member = yield* db('users.findMember', (client) =>
    Sql.first(
      { id: users.fields.id, email: users.fields.email, role: users.fields.role },
      client`SELECT "users"."id", "users"."email", "users"."role"
FROM "users"
WHERE "users"."id" = ${userId}`,
    ),
  );
  if (member === undefined) {
    return yield* new PublishGrantError({ reason: 'not_found', message: 'User was not found.' });
  }

  if (target.packageName !== null) {
    const packageName = target.packageName;
    const row = yield* db('packages.findByName', (client) =>
      Sql.first(
        { name: packages.fields.name },
        client`SELECT "npm_packages"."name"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${packageName}`,
      ),
    );
    if (row === undefined) {
      return yield* new PublishGrantError({
        reason: 'not_found',
        message: 'Package was not found.',
      });
    }
  }

  if (target.organizationId !== null && target.organizationScope === null) {
    return yield* new PublishGrantError({
      reason: 'not_found',
      message: 'Organization was not found.',
    });
  }

  if (member.role !== 'member') {
    return yield* new PublishGrantError({
      reason: 'recipient',
      message: 'Access can only be granted to members; administrators have full access.',
    });
  }

  return member;
});

/**
 * Finds the member's existing grant on the target and checks role agreement.
 */
const resolveExistingPublishGrant = Effect.fnUntraced(function* (input: {
  readonly member: { readonly id: string; readonly email: string };
  readonly packageName: string | null;
  readonly organizationId: string | null;
  readonly role: PackageRole;
}) {
  const { member, packageName, organizationId, role } = input;
  const existing = yield* db('publishGrants.findExisting', (client) =>
    Sql.first(
      { id: publishGrants.fields.id, role: publishGrants.fields.role },
      client`SELECT "npm_publish_grants"."id", "npm_publish_grants"."role"
FROM "npm_publish_grants"
WHERE ${Sql.and(
        sql`"npm_publish_grants"."user_id" = ${member.id}`,
        packageName === null
          ? sql`"npm_publish_grants"."organization_id" = ${organizationId ?? ''}`
          : sql`"npm_publish_grants"."package_name" = ${packageName}`,
      )}`,
    ),
  );
  if (existing === undefined) {
    return null;
  }

  if (existing.role !== role) {
    return yield* new PublishGrantError({
      reason: 'conflict',
      message: publishGrantConflictMessage(member.email, existing.role),
    });
  }

  return { id: existing.id, created: false } satisfies CreatePublishGrantResult;
});

/**
 * Grants a member a role on a package or organization.
 *
 * Administrators, owners of the package, and owners of the organization (for organization grants
 * and its packages) can do this.
 *
 * Guarded by the signed-in user check, then the grant management check, then the self-grant check
 * for non-administrators, all before the member or the target package is read and before anything
 * is written.
 */
export const createPublishGrantHandler = Effect.fn('publishGrants.createPublishGrantHandler')(
  function* (input: unknown) {
    const data = yield* decodeInput(CreateGrantSchema)(input);
    const actor = yield* (yield* CurrentUser).required;
    const target = yield* resolveTarget(data);
    yield* assertCanManageGrants(actor, target);
    if (actor.role !== 'admin' && data.userId === actor.id) {
      return yield* new PublishGrantError({
        reason: 'self_grant',
        message: PUBLISH_GRANT_SELF_GRANT_MESSAGE,
      });
    }

    const member = yield* loadPublishGrantMember(data.userId, target);
    const { packageName, organizationId, organizationScope } = target;
    const existingInput = { member, packageName, organizationId, role: data.role };
    const existing = yield* resolveExistingPublishGrant(existingInput);
    if (existing !== null) {
      return existing;
    }

    if (target.organizationArchived) {
      return yield* new PublishGrantError({
        reason: 'archived',
        message: PUBLISH_GRANT_ARCHIVED_MESSAGE,
      });
    }

    const id = yield* prefixedId('pgr');
    const eventId = yield* prefixedId('evt');
    const now = yield* nowSeconds;
    const grant: GrantAuditRow = {
      id,
      userId: member.id,
      userEmail: member.email,
      packageName,
      organizationId,
      organizationScope,
      role: data.role,
    };
    const failure = yield* runCreatePublishGrantBatch({
      id,
      eventId,
      now,
      actor,
      memberId: member.id,
      target,
      role: data.role,
      grant,
    });
    if (failure !== undefined) {
      if (isNpmBatchGuardViolation(failure)) {
        const refreshedTarget = yield* resolveTarget(data);
        const liveActor = yield* liveActorSubject(actor.id);
        yield* assertCanManageGrants(liveActor, refreshedTarget);
        yield* loadPublishGrantMember(data.userId, refreshedTarget);
        if (refreshedTarget.organizationArchived) {
          return yield* new PublishGrantError({
            reason: 'archived',
            message: PUBLISH_GRANT_ARCHIVED_MESSAGE,
          });
        }
      }

      // A concurrent request may have inserted the same grant between the check and the insert.
      const raced = yield* resolveExistingPublishGrant(existingInput);
      if (raced === null) {
        return yield* Effect.die(failure);
      }

      return raced;
    }

    return { id, created: true } satisfies CreatePublishGrantResult;
  },
);

/**
 * Changes the role of an existing grant; same permission rule as creating it.
 *
 * Guarded by the signed-in user check and the grant lookup, then the grant management check, then
 * the self-raise check for non-administrators, all before anything is written.
 */
export const updatePublishGrantRoleHandler = Effect.fn(
  'publishGrants.updatePublishGrantRoleHandler',
)(function* (input: unknown) {
  const data = yield* decodeInput(UpdateGrantRoleSchema)(input);
  const actor = yield* (yield* CurrentUser).required;
  const grant = yield* db('publishGrants.findDetailed', (client) =>
    Effect.map(
      selectGrants(client, sql`WHERE "npm_publish_grants"."id" = ${data.grantId}`),
      (result) => result[0],
    ),
  );
  if (grant === undefined) {
    return yield* new PublishGrantError({ reason: 'not_found', message: 'Grant was not found.' });
  }

  yield* assertCanManageGrants(actor, grant);
  if (grant.role === data.role) {
    return { ok: true, updated: false };
  }

  // Owners may step down but never raise their own role.
  if (actor.role !== 'admin' && grant.userId === actor.id && data.role === 'owner') {
    return yield* new PublishGrantError({
      reason: 'self_grant',
      message: PUBLISH_GRANT_SELF_GRANT_MESSAGE,
    });
  }

  // Archived organizations cannot receive role upgrades to owner.
  if (data.role === 'owner') {
    const resolvedGrantTarget = yield* resolveTarget({
      packageName: grant.packageName,
      organizationId: grant.organizationId,
    });
    if (grant.organizationStatus === 'archived' || resolvedGrantTarget.organizationArchived) {
      return yield* new PublishGrantError({
        reason: 'archived',
        message: PUBLISH_GRANT_ARCHIVED_MESSAGE,
      });
    }
  }

  const eventId = yield* prefixedId('evt');
  const now = yield* nowSeconds;
  const updated = yield* runUpdatePublishGrantBatch({
    grantId: data.grantId,
    eventId,
    now,
    actor,
    grant,
    role: data.role,
  });
  if (!updated) {
    const stillExists = yield* db('publishGrants.findAfterUpdate', (client) =>
      Sql.first(
        { id: publishGrants.fields.id },
        client`SELECT "npm_publish_grants"."id"
FROM "npm_publish_grants"
WHERE "npm_publish_grants"."id" = ${data.grantId}`,
      ),
    );
    if (stillExists === undefined) {
      return yield* new PublishGrantError({ reason: 'not_found', message: 'Grant was not found.' });
    }

    return { ok: true, updated: false };
  }

  return { ok: true, updated: true };
});

/**
 * Revokes a publish grant; same permission rule as creating it. Missing grants are ignored.
 *
 * Guarded by the signed-in user check and the grant lookup, then the grant management check, before
 * anything is written. A missing grant returns without a permission check, as before.
 */
export const deletePublishGrantHandler = Effect.fn('publishGrants.deletePublishGrantHandler')(
  function* (input: unknown) {
    const data = yield* decodeInput(DeleteGrantSchema)(input);
    const actor = yield* (yield* CurrentUser).required;
    const grant = yield* db('publishGrants.findDetailed', (client) =>
      Effect.map(
        selectGrants(client, sql`WHERE "npm_publish_grants"."id" = ${data.grantId}`),
        (result) => result[0],
      ),
    );
    if (grant === undefined) {
      return { ok: true, deleted: false };
    }

    yield* assertCanManageGrants(actor, grant);
    const eventId = yield* prefixedId('evt');
    const now = yield* nowSeconds;
    const deleted = yield* runDeletePublishGrantBatch({
      grantId: data.grantId,
      eventId,
      now,
      actor,
      grant,
    });
    return { ok: true, deleted };
  },
);
