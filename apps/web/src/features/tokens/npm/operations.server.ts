import type { AuthenticatedUser } from '@/server/runtime/current-user.server.ts';

import { INPUT_LIMITS } from '@/input-limits.ts';
import { requireAdminOrSelf, requireAdminRole } from '@/server/auth/roles.server.ts';
import { credentialId, duplicateIssuance, IssuanceId } from '@/server/issuance.server.ts';
import { decodeInput } from '@/server/runtime/bridge.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import { ResponseHeaders } from '@/server/runtime/request.server.ts';
import { AuditLogs } from '@/server/services/audit-logs.service.ts';
import { PublishGrants } from '@/server/services/publish-grants.service.ts';
import { nowSeconds } from '@/server/utils.server.ts';
import { maxLengthCheck } from '@/shared/form-schemas.ts';
import { maskTokenSecret, tokenPrefixForSecret } from '@tarlane/credentials';
import { generateTokenSecret, hashTokenSecret } from '@tarlane/credentials/effect';
import { tokens } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { Effect, Predicate, Schema, SchemaGetter } from 'effect';

import type { TokenCreateResult } from './model.ts';

import {
  assertActiveNpmTokenQuota,
  DEFAULT_NPM_TOKEN_PAGE_SIZE,
  insertNpmTokenGuarded,
  loadNpmTokenPage,
  MAX_ACTIVE_NPM_TOKENS_PER_USER,
  MAX_NPM_TOKEN_PAGE_SIZE,
} from './queries.server.ts';

export { assertActiveNpmTokenQuota, insertNpmTokenGuarded, MAX_ACTIVE_NPM_TOKENS_PER_USER };

/**
 * Seconds in one day, used to turn the form's expiry in days into a Unix timestamp.
 */
const SECONDS_PER_DAY = 24 * 60 * 60;

/**
 * Accepted organization scope syntax for npm token grants.
 */
const ORGANIZATION_SCOPE_PATTERN = /^@[a-z0-9][a-z0-9._-]*$/i;

/**
 * Accepted scoped and unscoped package name syntax for npm token grants.
 */
export const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;

/**
 * Package operation values accepted from dashboard token forms.
 */
const PermissionSchema = Schema.Literals(['read', 'publish']);

/**
 * Normalizes optional text inputs from token forms: missing, null and blank all become null.
 */
const optionalText = (maxLength: number, label: string) =>
  Schema.NullOr(Schema.Trim.check(maxLengthCheck(label, maxLength))).pipe(
    Schema.decodeTo(Schema.NullOr(Schema.String), {
      decode: SchemaGetter.transform((value: string | null) =>
        value === null || value.length === 0 ? null : value,
      ),
      encode: SchemaGetter.passthrough(),
    }),
    Schema.withDecodingDefaultType(Effect.succeed(null)),
  );

/**
 * Normalizes optional scope and package targets; npm names and scopes are lowercase.
 */
const optionalTarget = Schema.NullOr(
  Schema.Trim.check(maxLengthCheck('Target', INPUT_LIMITS.target)),
).pipe(
  Schema.decodeTo(Schema.NullOr(Schema.String), {
    decode: SchemaGetter.transform((value: string | null) =>
      value === null || value.length === 0 ? null : value.toLowerCase(),
    ),
    encode: SchemaGetter.passthrough(),
  }),
  Schema.withDecodingDefaultType(Effect.succeed(null)),
);

/**
 * Request schema for creating dashboard-managed automation tokens, applied after legacy field
 * normalization.
 */
const CreateTokenSchema = Schema.Struct({
  /**
   * Retry key supplied by a dashboard form.
   */
  issuanceId: IssuanceId,

  /**
   * Human-readable token name.
   */
  name: Schema.Trim.check(Schema.isMinLength(1), maxLengthCheck('Name', INPUT_LIMITS.name)),

  /**
   * Optional token description.
   */
  description: optionalText(INPUT_LIMITS.tokenDescription, 'Description'),

  /**
   * Package operations granted to the token.
   */
  permissions: Schema.Array(PermissionSchema)
    .check(Schema.isMinLength(1))
    .pipe(Schema.withDecodingDefaultType(Effect.succeed(['read'] as const))),

  /**
   * Target scope category covered by the token.
   */
  scopeType: Schema.Literals(['all', 'organization', 'package']).pipe(
    Schema.withDecodingDefaultType(Effect.succeed('all' as const)),
  ),

  /**
   * Scope or package target when `scopeType` is not `all`.
   */
  scopeTarget: optionalTarget,

  /**
   * Legacy read-only flag preserved for backwards compatibility.
   */
  readonly: Schema.Boolean.pipe(Schema.withDecodingDefaultType(Effect.succeed(true))),

  /**
   * Legacy package target field preserved for backwards compatibility.
   */
  packageTarget: optionalTarget,

  /**
   * Optional expiration window in days, or null for no expiration.
   */
  expiresInDays: Schema.NullOr(
    Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 365 })),
  ).pipe(Schema.withDecodingDefaultType(Effect.succeed(null))),
}).check(
  Schema.makeFilter((data) => {
    if (data.scopeType === 'organization') {
      if (data.scopeTarget === null || !ORGANIZATION_SCOPE_PATTERN.test(data.scopeTarget)) {
        return { path: ['scopeTarget'], issue: 'Use an organization scope like @tarlane.' };
      }
    }

    if (data.scopeType === 'package') {
      if (data.scopeTarget === null || !PACKAGE_NAME_PATTERN.test(data.scopeTarget)) {
        return { path: ['scopeTarget'], issue: 'Use a package name like pkg or @scope/pkg.' };
      }
    }

    return undefined;
  }),
);

/**
 * Parsed data accepted by the create-token operation.
 */
type CreateTokenData = typeof CreateTokenSchema.Type;

/**
 * Package operation value accepted for token grants.
 */
type TokenPermission = typeof PermissionSchema.Type;

/**
 * Normalized token grant scope.
 */
type TokenScope = {
  /**
   * Scope entity type stored in token_scopes.
   */
  entity: 'package' | 'scope';

  /**
   * Package name, organization scope, or wildcard target.
   */
  target: string;
};

/**
 * Request schema for token revocation operations.
 */
const TokenIdSchema = Schema.Struct({
  /**
   * Token identifier to revoke.
   */
  tokenId: Schema.Trim.check(Schema.isMinLength(1)),
});

/**
 * Validates one npm token listing page request. No input at all asks for the first page.
 */
const ListNpmTokensSchema = Schema.UndefinedOr(
  Schema.Struct({
    /**
     * Optional keyset pagination cursor pointing to the last seen token.
     */
    before: Schema.optional(
      Schema.Struct({
        /**
         * Creation timestamp of the cursor token in Unix seconds.
         */
        createdAt: Schema.Number.check(Schema.isInt()),

        /**
         * Identifier of the cursor token for tie-breaking.
         */
        id: Schema.String.check(Schema.isMinLength(1)),
      }),
    ),

    /**
     * Optional maximum number of tokens to return.
     */
    limit: Schema.optional(
      Schema.Number.check(
        Schema.isInt(),
        Schema.isBetween({ minimum: 1, maximum: MAX_NPM_TOKEN_PAGE_SIZE }),
      ),
    ),
  }),
);

/**
 * Lists dashboard-managed npm tokens one keyset page at a time.
 *
 * The cursor is the `createdAt` and `id` of the last token already seen. Guarded by the signed-in
 * user check, which runs after the input is decoded and before the response header is set or any
 * query runs.
 */
export const listNpmTokensHandler = Effect.fn('npmTokens.listNpmTokensHandler')(function* (
  input: unknown,
) {
  const data = yield* decodeInput(ListNpmTokensSchema)(input);
  yield* (yield* CurrentUser).required;
  yield* (yield* ResponseHeaders).set('cache-control', 'private, no-store');
  return yield* loadNpmTokenPage({
    pageSize: data?.limit ?? DEFAULT_NPM_TOKEN_PAGE_SIZE,
    before: data?.before,
  });
});

/**
 * Upgrades the legacy token form fields (`permission`, `readonly`, `packageTarget`) to
 * `permissions`, `scopeType` and `scopeTarget`, then decodes with {@link CreateTokenSchema}.
 */
const decodeCreateTokenInput = Effect.fnUntraced(function* (input: unknown) {
  if (!Predicate.isObject(input)) {
    return yield* decodeInput(CreateTokenSchema)(input);
  }

  const nextInput = { ...input };
  if (!('permissions' in nextInput) && 'permission' in nextInput) {
    nextInput.permissions = [nextInput.permission];
  }

  if (!('permissions' in nextInput) && nextInput.readonly === false) {
    nextInput.permissions = ['read', 'publish'];
  }

  if (
    !('scopeType' in nextInput) &&
    !('scopeTarget' in nextInput) &&
    typeof nextInput.packageTarget === 'string'
  ) {
    const packageTarget = nextInput.packageTarget.trim();
    if (packageTarget.length > 0) {
      nextInput.scopeType = 'package';
      nextInput.scopeTarget = packageTarget;
    }
  }

  return yield* decodeInput(CreateTokenSchema)(nextInput);
});

/**
 * Creates an npm automation token from dashboard input.
 *
 * Guarded by the signed-in user check, which runs after the input is decoded and before any query.
 * A member needs a publish grant covering the target to mint a publish token, and `all` scope is
 * administrator-only; both checks run before the token is stored. The secret is returned once and
 * never logged or audited.
 */
export const createTokenHandler = Effect.fn('npmTokens.createTokenHandler')(function* (
  input: unknown,
) {
  const data = yield* decodeCreateTokenInput(input);
  const user = yield* (yield* CurrentUser).required;
  const now = yield* nowSeconds;
  const secret = yield* generateTokenSecret('npm');
  const id = yield* credentialId('tok', user.id, data.issuanceId);
  const expiresAt = tokenExpiresAt(data, now);
  const permissions = deriveTokenPermissions(data);
  const scope = deriveTokenScope(data);
  const canRead = permissions.includes('read');
  const canPublish = permissions.includes('publish');
  yield* assertCanMintTokenPermissions(user, data, scope, canPublish);

  const readonly = !canPublish;
  yield* assertActiveNpmTokenQuota(user.id, id, now);

  const tokenHash = yield* hashTokenSecret(secret);
  const inserted = yield* insertNpmTokenGuarded({
    record: {
      id,
      name: data.name,
      description: data.description,
      tokenPrefix: tokenPrefixForSecret(secret),
      tokenHash,
      tokenMask: maskTokenSecret(secret),
      ownerUserId: user.id,
      kind: 'automation',
      readonly: readonly ? 1 : 0,
      canRead: canRead ? 1 : 0,
      canPublish: canPublish ? 1 : 0,
      bypass2fa: 0,
      cidrWhitelistJson: '[]',
      expiresAt,
      createdAt: now,
      updatedAt: now,
    },
    scopes: permissions.map((action) => ({ action, entity: scope.entity, target: scope.target })),
    actor: user,
    auditPayload: {
      ownerUserId: user.id,
      name: data.name,
      permissions,
      scopeType: data.scopeType,
      scopeTarget: scope.target,
      readonly,
      canRead,
      canPublish,
      packageTarget: data.packageTarget,
      expiresAt,
    },
  });
  if (!inserted) {
    return yield* duplicateIssuance();
  }

  return { id, secret, mask: maskTokenSecret(secret) } satisfies TokenCreateResult;
});

/**
 * Revokes a dashboard-managed npm automation token.
 *
 * Guarded by the signed-in user check, then by the administrator-or-owner check on the token's
 * owner, which runs after the token is read and before it is updated.
 */
export const revokeTokenHandler = Effect.fn('npmTokens.revokeTokenHandler')(function* (
  input: unknown,
) {
  const data = yield* decodeInput(TokenIdSchema)(input);
  const user = yield* (yield* CurrentUser).required;
  const audit = yield* AuditLogs;
  const token = yield* db('tokens.findOwner', (client) =>
    Sql.first(
      { ownerUserId: tokens.fields.ownerUserId },
      client`SELECT "npm_tokens"."owner_user_id" AS "ownerUserId"
FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${data.tokenId} LIMIT ${1}`,
    ),
  );
  // Members may revoke only their own tokens.
  yield* requireAdminOrSelf(user, token?.ownerUserId ?? '');
  const now = yield* nowSeconds;
  const revoked = yield* db('tokens.revoke', (client) =>
    Sql.rows(
      { id: tokens.fields.id },
      client`UPDATE "npm_tokens" SET "revoked_at" = ${now}, "updated_at" = ${now}
WHERE "npm_tokens"."id" = ${data.tokenId} AND "npm_tokens"."revoked_at" IS NULL
RETURNING "id"`,
    ),
  );
  if (token !== undefined && revoked.length > 0) {
    yield* audit.write({
      eventType: 'npm.token.revoke',
      actor: { userId: user.id, label: user.email },
      targetType: 'token',
      targetId: data.tokenId,
      payload: { ownerUserId: token.ownerUserId },
      now,
    });
  }

  return { ok: true };
});

/**
 * Returns the Unix time a new token expires, or null when the form sets no expiry. The expiry is
 * counted from `now` in whole days.
 */
function tokenExpiresAt(data: CreateTokenData, now: number): number | null {
  return data.expiresInDays === null ? null : now + data.expiresInDays * SECONDS_PER_DAY;
}

/**
 * Fails unless the member may mint a token with these permissions. Administrators pass. A member
 * may only mint publish tokens for packages their grants cover, and `all` scope is
 * administrator-only.
 */
const assertCanMintTokenPermissions = Effect.fnUntraced(function* (
  user: AuthenticatedUser,
  data: CreateTokenData,
  scope: TokenScope,
  canPublish: boolean,
) {
  if (!canPublish || user.role === 'admin') {
    return;
  }

  if (data.scopeType === 'all') {
    yield* requireAdminRole(user);
  }

  yield* (yield* PublishGrants).assertMemberCanPublishTo(user.id, {
    scopeType: data.scopeType,
    scopeTarget: scope.target,
  });
});

/**
 * Normalizes selected token permissions into stable grant order.
 */
function deriveTokenPermissions(data: CreateTokenData): Array<TokenPermission> {
  return (['read', 'publish'] satisfies Array<TokenPermission>).filter((permission) =>
    data.permissions.includes(permission),
  );
}

/**
 * Converts form scope selections into token scope rows.
 */
function deriveTokenScope(data: CreateTokenData): TokenScope {
  if (data.scopeType === 'organization') {
    return { entity: 'scope', target: data.scopeTarget ?? '' };
  }

  if (data.scopeType === 'package') {
    return { entity: 'package', target: data.scopeTarget ?? '' };
  }

  return { entity: 'package', target: '*' };
}
