import type { AuditPayload } from '@/server/services/audit-logs.service.ts';

import { prefixedId } from '@/server/ids.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import { WebError } from '@/server/runtime/errors.server.ts';
import { buildAuditStatement } from '@/server/services/audit-logs.service.ts';
import { NPM_REVISION_GUARD_CONSTRAINT, tokens, tokenScopes, users } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect, Schema } from 'effect';

import type { NpmTokenPage, NpmTokenSummary } from './model.ts';

/**
 * Most active (unrevoked, unexpired) npm tokens one user may hold at the same time.
 */
export const MAX_ACTIVE_NPM_TOKENS_PER_USER = 50;

/**
 * Tokens returned by one listing page when the caller gives no limit.
 */
export const DEFAULT_NPM_TOKEN_PAGE_SIZE = 100;

/**
 * Most npm tokens one listing page may return.
 */
export const MAX_NPM_TOKEN_PAGE_SIZE = 500;

/**
 * Upper bound on the cause chain searched for a tripped batch guard.
 */
const MAX_CAUSE_CHAIN_DEPTH = 10;

/**
 * Returns whether an error chain contains a tripped `npm_batch_guards` check constraint.
 */
function isNpmBatchGuardViolation(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_CHAIN_DEPTH && current instanceof Error; depth += 1) {
    if (current.message.includes(NPM_REVISION_GUARD_CONSTRAINT)) {
      return true;
    }

    current = current.cause;
  }

  return false;
}

/**
 * Builds the client-facing limit failure when a user reaches the active npm token cap.
 */
function activeNpmTokenLimitError(): WebError {
  return new WebError({
    reason: 'limit',
    message: `A user can have at most ${MAX_ACTIVE_NPM_TOKENS_PER_USER} active npm tokens. Revoke an unused token first.`,
  });
}

/**
 * Fails when `ownerUserId` already holds the maximum number of active (unrevoked, unexpired) npm
 * tokens, ignoring an already-stored `tokenId` so idempotent retries hit `duplicateIssuance`.
 */
export const assertActiveNpmTokenQuota = Effect.fnUntraced(function* (
  ownerUserId: string,
  tokenId: string,
  now: number,
) {
  const row = yield* db('tokens.countActiveForOwner', (client) =>
    Sql.first(
      { total: Schema.Number },
      client`SELECT count(*) AS "total"
FROM "npm_tokens"
WHERE "npm_tokens"."owner_user_id" = ${ownerUserId}
  AND "npm_tokens"."revoked_at" IS NULL
  AND ("npm_tokens"."expires_at" IS NULL OR "npm_tokens"."expires_at" > ${now})
  AND "npm_tokens"."id" <> ${tokenId}`,
    ),
  );
  if ((row?.total ?? 0) >= MAX_ACTIVE_NPM_TOKENS_PER_USER) {
    return yield* activeNpmTokenLimitError();
  }

  return undefined;
});

/**
 * Stores one npm token with its scopes and its audit event in one batch, guarded against the
 * per-user active token cap. Returns whether a new row was inserted (`false` means duplicate
 * issuance, which writes neither scopes nor an audit event).
 */
export const insertNpmTokenGuarded = Effect.fnUntraced(function* (input: {
  readonly record: {
    readonly id: string;
    readonly name: string;
    readonly description: string | null;
    readonly tokenPrefix: string;
    readonly tokenHash: string;
    readonly tokenMask: string;
    readonly ownerUserId: string;
    readonly kind: 'automation';
    readonly readonly: number;
    readonly canRead: number;
    readonly canPublish: number;
    readonly bypass2fa: number;
    readonly cidrWhitelistJson: string;
    readonly expiresAt: number | null;
    readonly createdAt: number;
    readonly updatedAt: number;
  };
  readonly scopes: ReadonlyArray<{
    readonly entity: 'package' | 'scope';
    readonly action: 'read' | 'publish';
    readonly target: string;
  }>;
  readonly actor: { readonly id: string; readonly email: string };
  readonly auditPayload: AuditPayload;
}) {
  const { record, scopes, actor, auditPayload } = input;
  const { id, ownerUserId, createdAt: now } = record;
  const eventId = yield* prefixedId('evt');
  // Holds only when this batch stored the token: a duplicate keeps the first secret's hash.
  const stored = sql`EXISTS (SELECT 1 FROM "npm_tokens" WHERE "npm_tokens"."id" = ${id} AND "npm_tokens"."token_hash" = ${record.tokenHash})`;
  const database = yield* Database;
  const results = yield* database
    .query('tokens.insert', (client) =>
      Sql.batch(client, [
        client`INSERT INTO "npm_batch_guards" ("reason")
SELECT ${'active_token_limit'}
WHERE NOT EXISTS (SELECT 1 FROM "npm_tokens" WHERE "npm_tokens"."id" = ${id})
  AND (
    SELECT count(*)
    FROM "npm_tokens"
    WHERE "npm_tokens"."owner_user_id" = ${ownerUserId}
      AND "npm_tokens"."revoked_at" IS NULL
      AND ("npm_tokens"."expires_at" IS NULL OR "npm_tokens"."expires_at" > ${now})
  ) >= ${MAX_ACTIVE_NPM_TOKENS_PER_USER}`,
        Sql.rows(
          { id: tokens.fields.id },
          client`INSERT INTO "npm_tokens" ${client.insert(record)}
ON CONFLICT ("id") DO NOTHING
RETURNING "id"`,
        ),
        ...scopes.map(
          (
            scope,
          ) => client`INSERT INTO "npm_token_scopes" ("token_id", "entity", "action", "target", "created_at")
SELECT ${id}, ${scope.entity}, ${scope.action}, ${scope.target}, ${now}
WHERE ${stored}`,
        ),
        buildAuditStatement(
          client,
          {
            id: eventId,
            eventType: 'npm.token.create',
            actor: { userId: actor.id, label: actor.email },
            targetType: 'token',
            targetId: id,
            payload: auditPayload,
            now,
          },
          stored,
        ),
      ]),
    )
    .pipe(
      Effect.catchIf(isNpmBatchGuardViolation, () => Effect.fail(activeNpmTokenLimitError())),
      Effect.catchTag('DatabaseError', Effect.die),
    );
  const inserted = results[1];
  return Array.isArray(inserted) && inserted.length > 0;
});

/**
 * Loads one keyset page of dashboard-managed npm tokens together with their scope grants.
 */
export const loadNpmTokenPage = Effect.fnUntraced(function* (input: {
  readonly pageSize: number;
  readonly before?: { readonly createdAt: number; readonly id: string } | undefined;
}) {
  const { pageSize, before } = input;
  const afterCursor =
    before === undefined
      ? sql`1`
      : Sql.or(
          sql`"npm_tokens"."created_at" < ${before.createdAt}`,
          Sql.and(
            sql`"npm_tokens"."created_at" = ${before.createdAt}`,
            sql`"npm_tokens"."id" > ${before.id}`,
          ),
        );
  const fetched = yield* db('tokens.listPage', (client) =>
    Sql.rows(
      {
        id: tokens.fields.id,
        name: tokens.fields.name,
        description: tokens.fields.description,
        mask: tokens.fields.tokenMask,
        ownerUserId: tokens.fields.ownerUserId,
        ownerEmail: Schema.NullOr(users.fields.email),
        ownerDisplayName: Schema.NullOr(users.fields.displayName),
        kind: tokens.fields.kind,
        readonly: tokens.fields.readonly,
        canRead: tokens.fields.canRead,
        canPublish: tokens.fields.canPublish,
        revokedAt: tokens.fields.revokedAt,
        expiresAt: tokens.fields.expiresAt,
        lastUsedAt: tokens.fields.lastUsedAt,
        createdAt: tokens.fields.createdAt,
      },
      client`SELECT "npm_tokens"."id",
  "npm_tokens"."name",
  "npm_tokens"."description",
  "npm_tokens"."token_mask" AS "mask",
  "npm_tokens"."owner_user_id" AS "ownerUserId",
  "users"."email" AS "ownerEmail",
  "users"."display_name" AS "ownerDisplayName",
  "npm_tokens"."kind",
  "npm_tokens"."readonly",
  "npm_tokens"."can_read" AS "canRead",
  "npm_tokens"."can_publish" AS "canPublish",
  "npm_tokens"."revoked_at" AS "revokedAt",
  "npm_tokens"."expires_at" AS "expiresAt",
  "npm_tokens"."last_used_at" AS "lastUsedAt",
  "npm_tokens"."created_at" AS "createdAt"
FROM "npm_tokens"
LEFT JOIN "users" ON "npm_tokens"."owner_user_id" = "users"."id"
WHERE ${Sql.and(
        Sql.or(sql`"npm_tokens"."kind" = ${'admin'}`, sql`"npm_tokens"."kind" = ${'automation'}`),
        afterCursor,
      )}
ORDER BY "npm_tokens"."created_at" DESC, "npm_tokens"."id" ASC LIMIT ${pageSize + 1}`,
    ),
  );
  const hasMore = fetched.length > pageSize;
  const pageRows = fetched.slice(0, pageSize);
  const grantsByToken = yield* loadNpmTokenGrantsByToken(pageRows.map((row) => row.id));
  return {
    tokens: pageRows.map((row): NpmTokenSummary => ({
      id: row.id,
      name: row.name,
      description: row.description,
      mask: row.mask,
      ownerUserId: row.ownerUserId ?? '',
      ownerEmail: row.ownerEmail,
      ownerDisplayName: row.ownerDisplayName,
      kind: row.kind,
      readonly: row.readonly === 1,
      canRead: row.canRead === 1,
      canPublish: row.canPublish === 1,
      revokedAt: row.revokedAt,
      expiresAt: row.expiresAt,
      lastUsedAt: row.lastUsedAt,
      grants: grantsByToken.get(row.id) ?? [],
      createdAt: row.createdAt,
    })),
    hasMore,
  } satisfies NpmTokenPage;
});

/**
 * Loads formatted scope grant labels grouped by token id in D1-safe chunks.
 */
const loadNpmTokenGrantsByToken = Effect.fnUntraced(function* (tokenIds: ReadonlyArray<string>) {
  const grantRows = (yield* Effect.forEach(
    Sql.chunk(tokenIds, Sql.D1_MAX_PARAMETERS),
    (chunk) =>
      db('tokenScopes.listForPage', (client) =>
        Sql.rows(
          {
            tokenId: tokenScopes.fields.tokenId,
            entity: tokenScopes.fields.entity,
            action: tokenScopes.fields.action,
            target: tokenScopes.fields.target,
          },
          client`SELECT "npm_token_scopes"."token_id" AS "tokenId",
  "npm_token_scopes"."entity",
  "npm_token_scopes"."action",
  "npm_token_scopes"."target"
FROM "npm_token_scopes"
WHERE "npm_token_scopes"."token_id" IN ${Sql.list(chunk)}`,
        ),
      ),
    { concurrency: 1 },
  )).flat();
  const grantsByToken = new Map<string, Array<string>>();
  for (const grant of grantRows) {
    const list = grantsByToken.get(grant.tokenId) ?? [];
    list.push(`${grant.entity}:${grant.action}:${grant.target}`);
    grantsByToken.set(grant.tokenId, list);
  }

  return grantsByToken;
});
