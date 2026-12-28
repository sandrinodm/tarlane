import type { AuditPayload } from '@/server/services/audit-logs.service.ts';

import { prefixedId } from '@/server/ids.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import { WebError } from '@/server/runtime/errors.server.ts';
import { buildAuditStatement } from '@/server/services/audit-logs.service.ts';
import {
  DOCKER_MANIFEST_REFERENCES_CONSTRAINT,
  dockerCredentials,
  dockerCredentialScopes,
} from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect, Schema } from 'effect';

import type { DockerCredentialPage, DockerCredentialSummary } from './model.ts';

/**
 * Most active (unrevoked, unexpired) Docker credentials one user may hold at the same time.
 */
export const MAX_ACTIVE_DOCKER_CREDENTIALS_PER_USER = 50;

/**
 * Credentials returned by one listing page when the caller gives no limit.
 */
export const DEFAULT_DOCKER_CREDENTIAL_PAGE_SIZE = 100;

/**
 * Most Docker credentials one listing page may return.
 */
export const MAX_DOCKER_CREDENTIAL_PAGE_SIZE = 500;

/**
 * Upper bound on the cause chain searched for a tripped batch guard.
 */
const MAX_CAUSE_CHAIN_DEPTH = 10;

/**
 * Returns whether an error chain contains a tripped `docker_publication_guards` constraint.
 */
function isDockerGuardViolation(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_CHAIN_DEPTH && current instanceof Error; depth += 1) {
    if (current.message.includes(DOCKER_MANIFEST_REFERENCES_CONSTRAINT)) {
      return true;
    }

    current = current.cause;
  }

  return false;
}

/**
 * Builds the client-facing limit failure when a user reaches the active Docker credential cap.
 */
function activeDockerCredentialLimitError(): WebError {
  return new WebError({
    reason: 'limit',
    message: `A user can have at most ${MAX_ACTIVE_DOCKER_CREDENTIALS_PER_USER} active Docker tokens. Revoke an unused token first.`,
  });
}

/**
 * Fails when `ownerUserId` already holds the maximum number of active (unrevoked, unexpired) Docker
 * credentials, ignoring an already-stored `credentialIdValue` so retries hit `duplicateIssuance`.
 */
export const assertActiveDockerCredentialQuota = Effect.fnUntraced(function* (
  ownerUserId: string,
  credentialIdValue: string,
  now: number,
) {
  const row = yield* db('dockerCredentials.countActiveForOwner', (client) =>
    Sql.first(
      { total: Schema.Number },
      client`SELECT count(*) AS "total"
FROM "docker_credentials"
WHERE "docker_credentials"."owner_user_id" = ${ownerUserId}
  AND "docker_credentials"."revoked_at" IS NULL
  AND ("docker_credentials"."expires_at" IS NULL OR "docker_credentials"."expires_at" > ${now})
  AND "docker_credentials"."id" <> ${credentialIdValue}`,
    ),
  );
  if ((row?.total ?? 0) >= MAX_ACTIVE_DOCKER_CREDENTIALS_PER_USER) {
    return yield* activeDockerCredentialLimitError();
  }

  return undefined;
});

/**
 * Stores one Docker credential with its scopes and its audit event in one batch, guarded against
 * the per-user active credential cap. Returns whether a new row was inserted (`false` means
 * duplicate issuance, which writes neither scopes nor an audit event).
 */
export const insertDockerCredentialGuarded = Effect.fnUntraced(function* (input: {
  readonly record: {
    readonly id: string;
    readonly name: string;
    readonly description: string | null;
    readonly tokenPrefix: string;
    readonly tokenHash: string;
    readonly tokenMask: string;
    readonly ownerUserId: string;
    readonly kind: 'automation';
    readonly cidrWhitelistJson: string;
    readonly expiresAt: number | null;
    readonly createdAt: number;
    readonly updatedAt: number;
  };
  readonly scopes: ReadonlyArray<{
    readonly entity: 'repository' | 'registry';
    readonly action: 'pull' | 'push' | 'delete' | 'catalog';
    readonly target: string;
  }>;
  readonly actor: { readonly id: string; readonly email: string };
  readonly artifactName: string;
  readonly auditPayload: AuditPayload;
}) {
  const { record, scopes, actor, artifactName, auditPayload } = input;
  const { id, ownerUserId, createdAt: now } = record;
  const eventId = yield* prefixedId('evt');
  // Holds only when this batch stored the credential: a duplicate keeps the first secret's hash.
  const stored = sql`EXISTS (SELECT 1 FROM "docker_credentials" WHERE "docker_credentials"."id" = ${id} AND "docker_credentials"."token_hash" = ${record.tokenHash})`;
  const database = yield* Database;
  const batchResults = yield* database
    .query('dockerCredentials.insert', (client) =>
      Sql.batch(client, [
        client`INSERT INTO "docker_publication_guards" ("reference")
SELECT ${'active_credential_limit'}
WHERE NOT EXISTS (SELECT 1 FROM "docker_credentials" WHERE "docker_credentials"."id" = ${id})
  AND (
    SELECT count(*)
    FROM "docker_credentials"
    WHERE "docker_credentials"."owner_user_id" = ${ownerUserId}
      AND "docker_credentials"."revoked_at" IS NULL
      AND ("docker_credentials"."expires_at" IS NULL OR "docker_credentials"."expires_at" > ${now})
  ) >= ${MAX_ACTIVE_DOCKER_CREDENTIALS_PER_USER}`,
        Sql.rows(
          { id: dockerCredentials.fields.id },
          client`INSERT INTO "docker_credentials" ${client.insert(record)}
ON CONFLICT ("id") DO NOTHING
RETURNING "id"`,
        ),
        ...scopes.map(
          (
            scope,
          ) => client`INSERT INTO "docker_credential_scopes" ("credential_id", "entity", "action", "target", "created_at")
SELECT ${id}, ${scope.entity}, ${scope.action}, ${scope.target}, ${now}
WHERE ${stored}`,
        ),
        buildAuditStatement(
          client,
          {
            id: eventId,
            eventType: 'docker.credential.create',
            actor: { userId: actor.id, label: actor.email },
            targetType: 'docker_credential',
            targetId: id,
            artifactKind: 'docker_image',
            artifactName,
            payload: auditPayload,
            now,
          },
          stored,
        ),
      ]),
    )
    .pipe(
      Effect.catchIf(isDockerGuardViolation, () => Effect.fail(activeDockerCredentialLimitError())),
      Effect.catchTag('DatabaseError', Effect.die),
    );
  const inserted = batchResults[1];
  return Array.isArray(inserted) && inserted.length > 0;
});

/**
 * Loads one keyset page of dashboard-managed Docker credentials together with their grant labels.
 */
export const loadDockerCredentialPage = Effect.fnUntraced(function* (input: {
  readonly pageSize: number;
  readonly before?: { readonly createdAt: number; readonly id: string } | undefined;
}) {
  const { pageSize, before } = input;
  const afterCursor =
    before === undefined
      ? sql`1`
      : Sql.or(
          sql`"docker_credentials"."created_at" < ${before.createdAt}`,
          Sql.and(
            sql`"docker_credentials"."created_at" = ${before.createdAt}`,
            sql`"docker_credentials"."id" > ${before.id}`,
          ),
        );
  // One extra row tells whether another page follows.
  const fetched = yield* db('dockerCredentials.listPage', (client) =>
    Sql.rows(
      {
        id: dockerCredentials.fields.id,
        ownerUserId: dockerCredentials.fields.ownerUserId,
        createdAt: dockerCredentials.fields.createdAt,
        expiresAt: dockerCredentials.fields.expiresAt,
        lastUsedAt: dockerCredentials.fields.lastUsedAt,
        name: dockerCredentials.fields.name,
        mask: dockerCredentials.fields.tokenMask,
        kind: dockerCredentials.fields.kind,
        revokedAt: dockerCredentials.fields.revokedAt,
      },
      client`SELECT "docker_credentials"."id",
  "docker_credentials"."owner_user_id" AS "ownerUserId",
  "docker_credentials"."created_at" AS "createdAt",
  "docker_credentials"."expires_at" AS "expiresAt",
  "docker_credentials"."last_used_at" AS "lastUsedAt",
  "docker_credentials"."name",
  "docker_credentials"."token_mask" AS "mask",
  "docker_credentials"."kind",
  "docker_credentials"."revoked_at" AS "revokedAt"
FROM "docker_credentials"
WHERE ${afterCursor}
ORDER BY "docker_credentials"."created_at" DESC, "docker_credentials"."id" ASC LIMIT ${pageSize + 1}`,
    ),
  );
  const hasMore = fetched.length > pageSize;
  const credentials = fetched.slice(0, pageSize);
  const scopes = yield* db('dockerCredentialScopes.listForPage', (client) => {
    const listedCredentialIds = Sql.rows(
      { id: dockerCredentials.fields.id },
      client`SELECT "docker_credentials"."id"
FROM "docker_credentials"
WHERE ${afterCursor}
ORDER BY "docker_credentials"."created_at" DESC, "docker_credentials"."id" ASC LIMIT ${pageSize + 1}`,
    );
    return Sql.rows(
      {
        credentialId: dockerCredentialScopes.fields.credentialId,
        entity: dockerCredentialScopes.fields.entity,
        action: dockerCredentialScopes.fields.action,
        target: dockerCredentialScopes.fields.target,
      },
      client`SELECT "docker_credential_scopes"."credential_id" AS "credentialId",
  "docker_credential_scopes"."entity",
  "docker_credential_scopes"."action",
  "docker_credential_scopes"."target"
FROM "docker_credential_scopes"
WHERE "docker_credential_scopes"."credential_id" IN ${Sql.list(listedCredentialIds)}
ORDER BY "docker_credential_scopes"."credential_id" ASC, "docker_credential_scopes"."entity" ASC, "docker_credential_scopes"."target" ASC, "docker_credential_scopes"."action" ASC`,
    );
  });
  const grantsByCredential = grantLabelsByCredential(scopes);

  return {
    credentials: credentials.map((credential): DockerCredentialSummary => ({
      id: credential.id,
      ownerUserId: credential.ownerUserId,
      createdAt: credential.createdAt,
      expiresAt: credential.expiresAt,
      lastUsedAt: credential.lastUsedAt,
      name: credential.name,
      mask: credential.mask,
      kind: credential.kind,
      revokedAt: credential.revokedAt,
      grants: grantsByCredential.get(credential.id) ?? [],
    })),
    hasMore,
  } satisfies DockerCredentialPage;
});

/**
 * Groups grant rows by credential id, labelling each grant as `entity:target:action`.
 */
function grantLabelsByCredential(
  scopes: ReadonlyArray<{
    readonly credentialId: string;
    readonly entity: string;
    readonly target: string;
    readonly action: string;
  }>,
): Map<string, Array<string>> {
  const grantsByCredential = new Map<string, Array<string>>();
  for (const scope of scopes) {
    const grants = grantsByCredential.get(scope.credentialId) ?? [];
    grants.push(`${scope.entity}:${scope.target}:${scope.action}`);
    grantsByCredential.set(scope.credentialId, grants);
  }

  return grantsByCredential;
}
