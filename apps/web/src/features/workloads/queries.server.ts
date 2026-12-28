import type { DatabaseClient } from '@tarlane/db/d1';

import {
  MAX_READ_TOKEN_TTL_SECONDS,
  MAX_WORKLOAD_DESCRIPTION_LENGTH,
  MAX_WORKLOAD_LABEL_LENGTH,
  MAX_WORKLOAD_NAME_LENGTH,
  MIN_READ_TOKEN_TTL_SECONDS,
} from '@/server/workloads.shared.ts';
import { maxLengthCheck } from '@/shared/form-schemas.ts';
import { Hashing } from '@tarlane/crypto';
import { npmWorkloadGrants, tokens, users, workloadProviders, workloads } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect, Option, Predicate, Schema, SchemaGetter } from 'effect';

import type { WorkloadClaims, WorkloadSummary } from './model.ts';

/**
 * Selects workload rows with creator details.
 */
export function selectWorkloadRows(client: DatabaseClient, suffix: Sql.Fragment = sql``) {
  return Sql.rows(
    {
      id: workloads.fields.id,
      name: workloads.fields.name,
      description: workloads.fields.description,
      provider: workloads.fields.provider,
      claimsJson: workloads.fields.claimsJson,
      subjectOwnerId: workloads.fields.subjectOwnerId,
      subjectId: workloads.fields.subjectId,
      subjectOwnerLabel: workloads.fields.subjectOwnerLabel,
      subjectLabel: workloads.fields.subjectLabel,
      audience: workloads.fields.audience,
      readTokenTtlSeconds: workloads.fields.readTokenTtlSeconds,
      enabled: workloads.fields.enabled,
      origin: workloads.fields.origin,
      lastExchangedAt: workloads.fields.lastExchangedAt,
      createdAt: workloads.fields.createdAt,
      updatedAt: workloads.fields.updatedAt,
      createdByEmail: Schema.NullOr(users.fields.email),
      createdByTokenName: Schema.NullOr(tokens.fields.name),
    },
    client`SELECT "workloads"."id",
  "workloads"."name",
  "workloads"."description",
  "workloads"."provider",
  "workloads"."claims_json" AS "claimsJson",
  "workloads"."subject_owner_id" AS "subjectOwnerId",
  "workloads"."subject_id" AS "subjectId",
  "workloads"."subject_owner_label" AS "subjectOwnerLabel",
  "workloads"."subject_label" AS "subjectLabel",
  "workloads"."audience",
  "workloads"."read_token_ttl_seconds" AS "readTokenTtlSeconds",
  "workloads"."enabled",
  "workloads"."origin",
  "workloads"."last_exchanged_at" AS "lastExchangedAt",
  "workloads"."created_at" AS "createdAt",
  "workloads"."updated_at" AS "updatedAt",
  "users"."email" AS "createdByEmail",
  "npm_tokens"."name" AS "createdByTokenName"
FROM "workloads"
LEFT JOIN "users" ON "users"."id" = "workloads"."created_by_user_id"
LEFT JOIN "npm_tokens" ON "npm_tokens"."id" = "workloads"."created_by_token_id" ${suffix}`,
  );
}

/**
 * Raw workload row returned by `selectWorkloadRows`.
 */
export type WorkloadRow = Effect.Success<ReturnType<typeof selectWorkloadRows>>[number];

/**
 * Grant counts of one workload.
 */
export type GrantCounts = {
  /**
   * Number of package grants.
   */
  packageGrantCount: number;

  /**
   * Number of organization grants.
   */
  organizationGrantCount: number;

  /**
   * Number of publish grants.
   */
  publishGrantCount: number;
};

/**
 * Counts grants per workload, optionally for one workload only.
 */
export function selectGrantCounts(client: DatabaseClient, workloadId?: string) {
  return Sql.rows(
    {
      workloadId: npmWorkloadGrants.fields.workloadId,
      packageGrantCount: Schema.Number,
      organizationGrantCount: Schema.Number,
      publishGrantCount: Schema.Number,
    },
    client`SELECT "npm_workload_grants"."workload_id" AS "workloadId",
  sum(case when "npm_workload_grants"."package_name" is not null then 1 else 0 end) AS "packageGrantCount",
  sum(case when "npm_workload_grants"."organization_id" is not null then 1 else 0 end) AS "organizationGrantCount",
  sum(case when "npm_workload_grants"."permission" = 'publish' then 1 else 0 end) AS "publishGrantCount"
FROM "npm_workload_grants"
${workloadId === undefined ? sql`` : sql`WHERE "npm_workload_grants"."workload_id" = ${workloadId}`}
GROUP BY "npm_workload_grants"."workload_id"`,
  );
}

/**
 * Indexes grant count rows by workload id.
 */
export function grantCountsByWorkload(
  rows: Effect.Success<ReturnType<typeof selectGrantCounts>>,
): Map<string, GrantCounts> {
  return new Map(
    rows.map((row) => [
      row.workloadId,
      {
        packageGrantCount: row.packageGrantCount,
        organizationGrantCount: row.organizationGrantCount,
        publishGrantCount: row.publishGrantCount,
      },
    ]),
  );
}

/**
 * Projects a workload row for the dashboard.
 */
export function toWorkloadSummary(
  row: WorkloadRow,
  counts: GrantCounts | undefined,
  currentAudience: string,
): WorkloadSummary {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    provider: row.provider,
    subjectOwnerLabel: row.subjectOwnerLabel,
    subjectLabel: row.subjectLabel,
    subjectOwnerId: row.subjectOwnerId,
    subjectId: row.subjectId,
    claims: parseClaims(row.claimsJson),
    enabled: row.enabled === 1,
    origin: row.origin,
    readTokenTtlSeconds: row.readTokenTtlSeconds,
    audience: row.audience,
    audienceIsCurrent: row.audience === currentAudience,
    packageGrantCount: counts?.packageGrantCount ?? 0,
    organizationGrantCount: counts?.organizationGrantCount ?? 0,
    publishGrantCount: counts?.publishGrantCount ?? 0,
    lastExchangedAt: row.lastExchangedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    createdByEmail: row.createdByEmail,
    createdByTokenName: row.createdByTokenName,
  };
}

/**
 * Encodes the ordered field values a workload revision covers.
 */
const encodeRevisionFields = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.NullOr(Schema.Union([Schema.String, Schema.Number])))),
);

/**
 * Digest of every field the edit form submits, so a save can tell whether the workload is still the
 * one the form was rendered from. State the form cannot change, such as `enabled` and grants, is
 * left out and never makes a form stale.
 */
export const workloadRevision = Effect.fnUntraced(function* (
  row: Pick<
    WorkloadRow,
    | 'name'
    | 'description'
    | 'readTokenTtlSeconds'
    | 'claimsJson'
    | 'subjectOwnerId'
    | 'subjectId'
    | 'subjectOwnerLabel'
    | 'subjectLabel'
  >,
) {
  const fields = yield* encodeRevisionFields([
    row.name,
    row.description,
    row.readTokenTtlSeconds,
    row.claimsJson,
    row.subjectOwnerId,
    row.subjectId,
    row.subjectOwnerLabel,
    row.subjectLabel,
  ]).pipe(Effect.orDie);
  return yield* (yield* Hashing).digestHex('SHA-256', fields);
});

/**
 * Whether new GitHub or GitLab claims still name the stored repository, so its pinned ids can be
 * kept.
 *
 * CircleCI and Vercel ids come from the claims themselves and never need resolving.
 */
export function repositoryUnchanged(
  provider: WorkloadSummary['provider'],
  currentClaimsJson: string,
  nextClaims: Readonly<Record<string, Schema.Json | undefined>>,
): boolean {
  if (provider !== 'github' && provider !== 'gitlab') {
    return false;
  }

  const key = provider === 'github' ? 'repository' : 'project_path';
  const current = parseClaims(currentClaimsJson)[key];
  return typeof current === 'string' && current === nextClaims[key];
}

/**
 * Decoder for stored JSON objects in workload claim and metadata columns.
 */
const decodeJsonObject = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));

/**
 * Converts a `Schema.Json` value into the recursive `WorkloadClaims` value shape.
 */
function toClaimValue(value: Schema.Json): WorkloadClaims[string] {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(toClaimValue);
  }

  const result: WorkloadClaims = {};
  for (const [key, entry] of Object.entries(value)) {
    result[key] = toClaimValue(entry);
  }

  return result;
}

/**
 * Parses stored claims JSON, returning an empty object for malformed rows.
 */
export function parseClaims(json: string): WorkloadClaims {
  const parsed = decodeJsonObject(json);
  if (Option.isNone(parsed) || !Predicate.isObject(parsed.value)) {
    return {};
  }

  const claims: WorkloadClaims = {};
  for (const [key, entry] of Object.entries(parsed.value)) {
    claims[key] = toClaimValue(entry);
  }

  return claims;
}

/**
 * Parses unverified client metadata, keeping string values only.
 */
export function parseClientMetadata(json: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(parseClaims(json)).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

/**
 * Trimmed non-empty string, as `z.string().trim().min(1)` accepted.
 */
const TrimmedNonEmpty = Schema.Trim.check(Schema.isMinLength(1));

/**
 * Trims optional text, turning empty strings and `null` into `null`; the result is at most `limit`
 * characters long after trimming.
 */
const OptionalText = (label: string, limit: number) =>
  Schema.NullOr(Schema.Trim.check(maxLengthCheck(label, limit))).pipe(
    Schema.decodeTo(Schema.NullOr(Schema.String), {
      decode: SchemaGetter.transform((value: string | null) =>
        value === null || value.length === 0 ? null : value,
      ),
      encode: SchemaGetter.passthrough(),
    }),
  );

/**
 * Optional text that is `null` when the key is missing, as the create form sends it.
 */
const OptionalTextOrNull = (label: string, limit: number) =>
  OptionalText(label, limit).pipe(Schema.withDecodingDefaultType(Effect.succeed(null)));

/**
 * Field label for the owner label in validation messages.
 */
const OWNER_LABEL_FIELD = 'Owner label';

/**
 * Field label for the project label in validation messages.
 */
const PROJECT_LABEL_FIELD = 'Project label';

/**
 * Request schema for a workload name.
 */
const NameSchema = Schema.Trim.check(
  Schema.isMinLength(1, { message: 'Name is required.' }),
  maxLengthCheck('Name', MAX_WORKLOAD_NAME_LENGTH),
);

/**
 * Request schema for the read token lifetime.
 */
const TtlSchema = Schema.Number.check(
  Schema.isInt({ message: 'Read token lifetime must be a whole number of seconds.' }),
  Schema.isBetween(
    { minimum: MIN_READ_TOKEN_TTL_SECONDS, maximum: MAX_READ_TOKEN_TTL_SECONDS },
    { message: 'Read token lifetime must be between 5 and 60 minutes.' },
  ),
);

/**
 * Request schema for a workload id.
 */
export const WorkloadIdSchema = Schema.Struct({
  /**
   * Stable workload identifier.
   */
  workloadId: TrimmedNonEmpty,
});

/**
 * Request schema for creating a workload.
 */
export const CreateWorkloadSchema = Schema.Struct({
  /**
   * OIDC workload provider.
   */
  provider: Schema.Literals(workloadProviders),

  /**
   * Human-readable workload name.
   */
  name: NameSchema,

  /**
   * Optional workload description.
   */
  description: OptionalTextOrNull('Description', MAX_WORKLOAD_DESCRIPTION_LENGTH),

  /**
   * Optional custom read token TTL in seconds.
   */
  readTokenTtlSeconds: Schema.optional(TtlSchema),

  /**
   * Provider-specific claim selector payload validated by the provider adapter.
   */
  claims: Schema.Unknown,

  /**
   * Optional display label for the subject owner.
   */
  subjectOwnerLabel: OptionalTextOrNull(OWNER_LABEL_FIELD, MAX_WORKLOAD_LABEL_LENGTH),

  /**
   * Optional display label for the subject project or repository.
   */
  subjectLabel: OptionalTextOrNull(PROJECT_LABEL_FIELD, MAX_WORKLOAD_LABEL_LENGTH),
});

/**
 * Request schema for editing a workload.
 */
export const UpdateWorkloadSchema = Schema.Struct({
  /**
   * Stable workload identifier.
   */
  workloadId: TrimmedNonEmpty,

  /**
   * Revision the edit was based on. The dashboard form always sends it, because it submits every
   * field; a caller that sends only the fields it changes may omit it.
   */
  revision: Schema.optional(Schema.String),

  /**
   * Optional updated workload name.
   */
  name: Schema.optional(NameSchema),

  /**
   * Optional updated workload description.
   */
  description: Schema.optional(OptionalText('Description', MAX_WORKLOAD_DESCRIPTION_LENGTH)),

  /**
   * Optional updated read token TTL in seconds.
   */
  readTokenTtlSeconds: Schema.optional(TtlSchema),

  /**
   * Optional updated provider claim selectors.
   */
  claims: Schema.optional(Schema.Unknown),

  /**
   * Optional updated display labels for providers without derived labels.
   */
  labels: Schema.optional(
    Schema.Struct({
      /**
       * Optional display label for the subject owner.
       */
      subjectOwnerLabel: Schema.optional(
        OptionalText(OWNER_LABEL_FIELD, MAX_WORKLOAD_LABEL_LENGTH),
      ),

      /**
       * Optional display label for the subject project or repository.
       */
      subjectLabel: Schema.optional(OptionalText(PROJECT_LABEL_FIELD, MAX_WORKLOAD_LABEL_LENGTH)),
    }),
  ),
});

/**
 * Request schema for enabling or disabling a workload.
 */
export const SetWorkloadEnabledSchema = Schema.Struct({
  /**
   * Stable workload identifier.
   */
  workloadId: TrimmedNonEmpty,

  /**
   * Target enabled state.
   */
  enabled: Schema.Boolean,
});
