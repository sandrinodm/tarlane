import type { AuthenticatedUser } from '@/server/runtime/current-user.server.ts';

import { INPUT_LIMITS } from '@/input-limits.ts';
import { requireAdminOrSelf, requireAdminRole } from '@/server/auth/roles.server.ts';
import { credentialId, duplicateIssuance, IssuanceId } from '@/server/issuance.server.ts';
import { decodeInput } from '@/server/runtime/bridge.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import { ResponseHeaders } from '@/server/runtime/request.server.ts';
import { AuditLogs } from '@/server/services/audit-logs.service.ts';
import {
  DOCKER_CREDENTIAL_TARGET_MESSAGE,
  DockerGrants,
  normalizeDockerCredentialTarget,
} from '@/server/services/docker-repository-grants.service.ts';
import { nowSeconds } from '@/server/utils.server.ts';
import { maxLengthCheck } from '@/shared/form-schemas.ts';
import { maskTokenSecret, tokenPrefixForSecret } from '@tarlane/credentials';
import { generateTokenSecret, hashTokenSecret } from '@tarlane/credentials/effect';
import { dockerCredentials } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { Effect, Schema, SchemaGetter, SchemaIssue } from 'effect';

import type { DockerCredentialCreateResult } from './model.ts';

import {
  assertActiveDockerCredentialQuota,
  DEFAULT_DOCKER_CREDENTIAL_PAGE_SIZE,
  insertDockerCredentialGuarded,
  loadDockerCredentialPage,
  MAX_ACTIVE_DOCKER_CREDENTIALS_PER_USER,
  MAX_DOCKER_CREDENTIAL_PAGE_SIZE,
} from './queries.server.ts';

export { MAX_ACTIVE_DOCKER_CREDENTIALS_PER_USER };

/**
 * Seconds in one day, used to turn the form's expiry in days into a Unix timestamp.
 */
const SECONDS_PER_DAY = 24 * 60 * 60;

/**
 * Text field that is blank when empty: trimmed, longer than `maxLength` is rejected with the
 * field's message, and an empty value becomes null.
 */
const optionalText = (maxLength: number, label: string) =>
  Schema.Trim.check(maxLengthCheck(label, maxLength)).pipe(
    Schema.decodeTo(Schema.NullOr(Schema.String), {
      decode: SchemaGetter.transform((value: string) => (value.length === 0 ? null : value)),
      encode: SchemaGetter.transform((value: string | null) => value ?? ''),
    }),
  );

/**
 * Repository target of a credential: empty for every repository, else a repository, `namespace/*`,
 * or `*`.
 *
 * Normalized to lowercase and validated for every role.
 */
const RepositoryTargetSchema = optionalText(INPUT_LIMITS.target, 'Repository target').pipe(
  Schema.decodeTo(Schema.NullOr(Schema.String), {
    decode: SchemaGetter.transformEffect((value: string | null) => {
      if (value === null) {
        return Effect.succeed(null);
      }

      const target = normalizeDockerCredentialTarget(value);
      return target === null
        ? Effect.fail(
            new SchemaIssue.InvalidValue({ message: DOCKER_CREDENTIAL_TARGET_MESSAGE }, value),
          )
        : Effect.succeed(target);
    }),
    encode: SchemaGetter.passthrough(),
  }),
);

/**
 * Docker Credential Action Schema.
 */
const DockerCredentialActionSchema = Schema.Literals(['pull', 'push', 'delete']);

/**
 * Registry-level catalog grant flag (administrators only).
 */
const CatalogSchema = Schema.Boolean.pipe(Schema.withDecodingDefaultType(Effect.succeed(false)));

/**
 * Create Docker Credential Schema.
 */
const CreateDockerCredentialSchema = Schema.Struct({
  /**
   * Retry key supplied by a dashboard form.
   */
  issuanceId: IssuanceId,

  /**
   * Credential display name.
   */
  name: Schema.Trim.check(Schema.isMinLength(1), maxLengthCheck('Name', INPUT_LIMITS.name)),

  /**
   * Optional credential description.
   */
  description: optionalText(INPUT_LIMITS.tokenDescription, 'Description'),

  /**
   * Optional repository or namespace wildcard scope.
   */
  repositoryTarget: RepositoryTargetSchema,

  /**
   * Repository actions granted to this credential.
   */
  actions: Schema.Array(DockerCredentialActionSchema).pipe(
    Schema.withDecodingDefaultType(Effect.succeed(['pull', 'push'] as const)),
  ),

  /**
   * Whether the credential includes the administrator-only registry catalog grant.
   */
  catalog: CatalogSchema,

  /**
   * Optional expiration window in days, or null for no expiration.
   */
  expiresInDays: Schema.NullOr(
    Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 365 })),
  ).pipe(Schema.withDecodingDefaultType(Effect.succeed(null))),
}).check(
  Schema.makeFilter((data) =>
    data.actions.length > 0 || data.catalog
      ? undefined
      : { path: ['actions'], issue: 'Select at least one grant.' },
  ),
);

/**
 * Parsed data accepted by the create-credential operation.
 */
type CreateDockerCredentialData = typeof CreateDockerCredentialSchema.Type;

/**
 * Docker Credential Id Schema.
 */
const DockerCredentialIdSchema = Schema.Struct({
  /**
   * Credential identifier.
   */
  credentialId: Schema.Trim.check(Schema.isMinLength(1)),
});

/**
 * Validates one Docker credential listing page request. No input at all asks for the first page.
 */
const ListDockerCredentialsSchema = Schema.UndefinedOr(
  Schema.Struct({
    /**
     * Optional keyset pagination cursor pointing to the last seen credential.
     */
    before: Schema.optional(
      Schema.Struct({
        /**
         * Creation timestamp of the cursor credential in Unix seconds.
         */
        createdAt: Schema.Number.check(Schema.isInt()),

        /**
         * Identifier of the cursor credential for tie-breaking.
         */
        id: Schema.String.check(Schema.isMinLength(1)),
      }),
    ),

    /**
     * Optional maximum number of credentials to return.
     */
    limit: Schema.optional(
      Schema.Number.check(
        Schema.isInt(),
        Schema.isBetween({ minimum: 1, maximum: MAX_DOCKER_CREDENTIAL_PAGE_SIZE }),
      ),
    ),
  }),
);

/**
 * Lists dashboard-managed Docker credentials one keyset page at a time.
 *
 * The cursor is the `createdAt` and `id` of the last credential already seen. Guarded by the
 * signed-in user check, which runs after the input is decoded and before the response header is set
 * or any query runs.
 */
export const listDockerCredentialsHandler = Effect.fn('dockerTokens.listDockerCredentialsHandler')(
  function* (input: unknown) {
    const data = yield* decodeInput(ListDockerCredentialsSchema)(input);
    yield* (yield* CurrentUser).required;
    yield* (yield* ResponseHeaders).set('cache-control', 'private, no-store');
    return yield* loadDockerCredentialPage({
      pageSize: data?.limit ?? DEFAULT_DOCKER_CREDENTIAL_PAGE_SIZE,
      before: data?.before,
    });
  },
);

/**
 * Creates a dashboard-managed Docker registry credential.
 *
 * Guarded by the signed-in user check, which runs after the input is decoded and before any query.
 * The catalog grant needs an administrator, and a member needs a grant covering the target for push
 * and delete; both checks run before the credential is stored. The secret is returned once and
 * never logged or audited.
 */
export const createDockerCredentialHandler = Effect.fn(
  'dockerTokens.createDockerCredentialHandler',
)(function* (input: unknown) {
  const data = yield* decodeInput(CreateDockerCredentialSchema)(input);
  const user = yield* (yield* CurrentUser).required;
  yield* assertCanCreateCredential(user, data);

  const now = yield* nowSeconds;
  const secret = yield* generateTokenSecret('dck');
  const id = yield* credentialId('dck', user.id, data.issuanceId);
  const expiresAt = data.expiresInDays === null ? null : now + data.expiresInDays * SECONDS_PER_DAY;
  yield* assertActiveDockerCredentialQuota(user.id, id, now);

  const tokenHash = yield* hashTokenSecret(secret);
  const target = data.repositoryTarget ?? '*';
  const actions = credentialActions(data);
  const inserted = yield* insertDockerCredentialGuarded({
    record: {
      id,
      name: data.name,
      description: data.description,
      tokenPrefix: tokenPrefixForSecret(secret),
      tokenHash,
      tokenMask: maskTokenSecret(secret),
      ownerUserId: user.id,
      kind: 'automation',
      cidrWhitelistJson: '[]',
      expiresAt,
      createdAt: now,
      updatedAt: now,
    },
    scopes: [
      ...actions.map((action) => ({ entity: 'repository' as const, action, target })),
      ...(data.catalog
        ? [{ entity: 'registry' as const, action: 'catalog' as const, target: 'catalog' }]
        : []),
    ],
    actor: user,
    artifactName: target,
    auditPayload: {
      ownerUserId: user.id,
      name: data.name,
      target,
      expiresAt,
      actions,
      catalog: data.catalog,
    },
  });
  if (!inserted) {
    return yield* duplicateIssuance();
  }

  return { id, secret, mask: maskTokenSecret(secret) } satisfies DockerCredentialCreateResult;
});

/**
 * Fails unless the user may create a credential with these settings. The catalog grant is
 * administrator-only. Members may mint push and delete credentials only for repositories their
 * grants cover; pull-only credentials are open to every member.
 */
const assertCanCreateCredential = Effect.fnUntraced(function* (
  user: AuthenticatedUser,
  data: CreateDockerCredentialData,
) {
  if (data.catalog) {
    yield* requireAdminRole(user);
  }

  if (user.role !== 'admin' && data.actions.some((action) => action !== 'pull')) {
    yield* (yield* DockerGrants).assertMemberCanUseTarget(user.id, data.repositoryTarget ?? '*');
  }
});

/**
 * Returns the registry actions a new credential is granted, in pull, push, delete order. Push and
 * delete need pull in the registry, so pull is always included with them.
 */
function credentialActions(
  data: CreateDockerCredentialData,
): Array<typeof DockerCredentialActionSchema.Type> {
  const requested = new Set(data.actions);
  if (requested.has('push') || requested.has('delete')) {
    requested.add('pull');
  }

  return (['pull', 'push', 'delete'] as const).filter((action) => requested.has(action));
}

/**
 * Revokes a dashboard-managed Docker registry credential.
 *
 * Guarded by the signed-in user check, then by the administrator-or-owner check on the credential's
 * owner, which runs after the credential is read and before it is updated.
 */
export const revokeDockerCredentialHandler = Effect.fn(
  'dockerTokens.revokeDockerCredentialHandler',
)(function* (input: unknown) {
  const data = yield* decodeInput(DockerCredentialIdSchema)(input);
  const user = yield* (yield* CurrentUser).required;
  const audit = yield* AuditLogs;
  const now = yield* nowSeconds;
  const credential = yield* db('dockerCredentials.findOwner', (client) =>
    Sql.first(
      { ownerUserId: dockerCredentials.fields.ownerUserId },
      client`SELECT "docker_credentials"."owner_user_id" AS "ownerUserId"
FROM "docker_credentials"
WHERE "docker_credentials"."id" = ${data.credentialId} LIMIT ${1}`,
    ),
  );
  // Members may revoke only their own tokens.
  yield* requireAdminOrSelf(user, credential?.ownerUserId ?? '');

  const revoked = yield* db('dockerCredentials.revoke', (client) =>
    Sql.rows(
      { id: dockerCredentials.fields.id },
      client`UPDATE "docker_credentials" SET "revoked_at" = ${now}, "updated_at" = ${now}
WHERE "docker_credentials"."id" = ${data.credentialId} AND "docker_credentials"."revoked_at" IS NULL
RETURNING "id"`,
    ),
  );
  if (credential !== undefined && revoked.length > 0) {
    yield* audit.write({
      eventType: 'docker.credential.revoke',
      actor: { userId: user.id, label: user.email },
      targetType: 'docker_credential',
      targetId: data.credentialId,
      payload: { ownerUserId: credential.ownerUserId },
      now,
    });
  }

  return { ok: true };
});
