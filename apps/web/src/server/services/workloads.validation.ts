import type { WorkloadProvider } from '@tarlane/db';
import type {
  NormalizedWorkloadConfig,
  WorkloadIdentityKey,
  WorkloadProviderAdapter,
} from '@tarlane/trusted-publishing';

import { workloads } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import {
  canonicalizeWorkloadClaims,
  ciSelectorProblem,
  getWorkloadProviderAdapter,
} from '@tarlane/trusted-publishing';
import { resolveTrustedPublisherIdentity } from '@tarlane/trusted-publishing/effect';
import { Cause, Effect, Option, Predicate, Schema, SchemaIssue } from 'effect';

import type { ClientFacing } from '../runtime/errors.server.ts';
import type { ExistingWorkload } from '../workloads.shared.ts';

import { WebConfig } from '../runtime/config.server.ts';
import { db } from '../runtime/db.server.ts';
import { workloadConflictMessage } from '../workloads.shared.ts';

/**
 * Expected failure of a workload or workload grant action.
 *
 * `message` reaches the browser verbatim, exactly as the message of the error classes it replaces
 * did; the dashboard parses it for some reasons (see `classifyWorkloadServerError`).
 *
 * - `invalid_input`: the request, selectors or provider lookup were rejected.
 * - `not_found`: the workload, grant, package or organization does not exist.
 * - `conflict`: another workload has the same identity; the message ends with the machine-readable
 *   suffix containing the existing workload ID and state.
 * - `limit`: a v1 limit is reached.
 * - `permission`: the actor may not manage access to the target.
 * - `grant_conflict`: the workload already holds a different grant on the target.
 * - `archived`: the target organization is archived.
 */
export class WorkloadError
  extends Schema.TaggedError<WorkloadError>()('WorkloadError', {
    /**
     * Machine-readable category for logs and tests.
     */
    reason: Schema.Literals([
      'invalid_input',
      'not_found',
      'conflict',
      'limit',
      'permission',
      'grant_conflict',
      'archived',
    ]),

    /**
     * Text shown to the user.
     */
    message: Schema.String,
  })
  implements ClientFacing
{
  /**
   * Marks the message as safe to show in the dashboard.
   */
  readonly clientFacing = true as const;
}

/**
 * Builds the failure for input the dashboard shows as-is.
 */
export function invalidWorkloadInput(message: string): WorkloadError {
  return new WorkloadError({ reason: 'invalid_input', message });
}

/**
 * Builds the failure for a duplicate workload identity.
 */
export function workloadConflict(existing: ExistingWorkload): WorkloadError {
  return new WorkloadError({ reason: 'conflict', message: workloadConflictMessage(existing) });
}

/**
 * Longest canonical claims JSON, matching the `workloads.claims_json` CHECK.
 */
const MAX_CLAIMS_JSON_LENGTH = 4000;

/**
 * Vercel owner ids (team ids usually start with `team_`; hobby owner id formats are unverified).
 */
const VERCEL_TEAM_ID_PATTERN = /^[A-Za-z0-9_]{1,64}$/;

/**
 * Vercel project ids as shown in Project Settings and `.vercel/project.json`.
 */
const VERCEL_PROJECT_ID_PATTERN = /^prj_[A-Za-z0-9]{1,64}$/;

/**
 * Vercel custom environment ids.
 */
const VERCEL_CUSTOM_ENVIRONMENT_ID_PATTERN = /^env_[A-Za-z0-9]{1,64}$/;

/**
 * Vercel environments a workload can allow.
 */
const VERCEL_ENVIRONMENT_NAMES: ReadonlySet<string> = new Set([
  'production',
  'preview',
  'development',
]);

/**
 * Decoder for persisted JSON claims text.
 */
const decodeJsonUnknown = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

/**
 * Logs an unexpected failure server-side and fails with a generic message for the client.
 *
 * The log carries `event`, the generic message and the error; the message is the only thing the
 * dashboard sees.
 */
export const genericWorkloadFailure = Effect.fn('Workloads.genericWorkloadFailure')(function* (
  event: string,
  message: string,
  error: unknown,
) {
  yield* Effect.logError(message, Cause.die(error)).pipe(Effect.annotateLogs({ event }));

  return yield* invalidWorkloadInput(message);
});

/**
 * Formats a schema failure as the message of its first issue, without the path.
 */
const firstIssueMessage = SchemaIssue.makeFormatterStandardSchemaV1();

/**
 * Decodes operation input, turning the first schema issue into the message the dashboard shows.
 * Messages written on a check are kept; the default wording of the Schema library applies to the
 * rest.
 */
export const parseWorkloadInput =
  <S extends Schema.Decoder<unknown>>(schema: S) =>
  (input: unknown): Effect.Effect<S['Type'], WorkloadError> =>
    Schema.decodeUnknownEffect(schema)(input).pipe(
      Effect.mapError((error) =>
        invalidWorkloadInput(
          firstIssueMessage(error.issue).issues[0]?.message ?? 'The request is invalid.',
        ),
      ),
    );

/**
 * Canonicalizes stored claims JSON, or returns the raw JSON when it fails validation.
 */
export function canonicalStoredClaimsJson(provider: WorkloadProvider, claimsJson: string): string {
  return storedClaimsJson(provider, claimsJson) ?? claimsJson;
}

/**
 * Optional display-only labels supplied with workload input.
 */
export type WorkloadLabelsInput = {
  /**
   * Owner label such as a Vercel team slug; used when the claims carry none.
   */
  readonly subjectOwnerLabel?: string | null | undefined;

  /**
   * Subject label such as a Vercel project name; used when the claims carry none.
   */
  readonly subjectLabel?: string | null | undefined;
};

/**
 * Validates provider claims and returns the canonical workload config.
 *
 * Labels derived from the claims (GitHub owner/repository, GitLab namespace and project, CircleCI
 * repository origin) win; supplied labels fill the gaps (Vercel team slug and project name).
 *
 * The provider adapters reject unknown claim keys themselves, so anything stored here is accepted
 * again when the registry re-validates it at exchange.
 */
export const normalizeWorkloadInput = Effect.fn('Workloads.normalizeWorkloadInput')(function* (
  provider: WorkloadProvider,
  claims: unknown,
  labels: WorkloadLabelsInput = {},
) {
  const adapter = getWorkloadProviderAdapter(provider);
  if (adapter === null) {
    return yield* invalidWorkloadInput('Unsupported workload provider.');
  }

  if (provider === 'vercel') {
    yield* assertVercelClaims(claims);
  }

  const normalized = adapter.normalizeConfig({ type: provider, claims });
  if (normalized === null) {
    return yield* invalidWorkloadInput(configProblem(adapter.label, adapter, provider, claims));
  }

  const selectorProblem = ciSelectorProblem(normalized);
  if (selectorProblem !== null) {
    return yield* invalidWorkloadInput(selectorProblem);
  }

  if (normalized.claimsJson.length > MAX_CLAIMS_JSON_LENGTH) {
    return yield* invalidWorkloadInput(
      `Workload selectors must be at most ${MAX_CLAIMS_JSON_LENGTH} characters.`,
    );
  }

  return {
    ...normalized,
    subjectOwnerLabel: normalized.subjectOwnerLabel ?? labels.subjectOwnerLabel ?? null,
    subjectLabel: normalized.subjectLabel ?? labels.subjectLabel ?? null,
  } satisfies NormalizedWorkloadConfig;
});

/**
 * Message logged and shown when the provider lookup fails unexpectedly.
 */
const IDENTITY_LOOKUP_FAILED_MESSAGE =
  'Could not look up the repository right now. Try again in a moment.';

/**
 * Resolves the immutable subject ids of a normalized workload config.
 *
 * CircleCI and Vercel configs carry their ids; GitHub and GitLab ids come from the provider APIs
 * using `TRUSTED_PUBLISHING_*_TOKEN` when configured.
 *
 * The lookups go to `api.github.com` and `gitlab.com`, hosts fixed in the resolver, using the
 * ambient `HttpClient` provided by the web runtime; no URL here comes from a user. Tokens stay
 * `Redacted` until the request is built and are never logged. A failure the resolver reports
 * (private repository, rejected claim) is shown as its message; anything else is logged as
 * `workload.identity.resolve_failed` and shown as a generic text.
 */
export const resolveWorkloadIdentity = Effect.fn('Workloads.resolveWorkloadIdentity')(function* (
  normalized: NormalizedWorkloadConfig,
) {
  if (normalized.subjectOwnerId !== null && normalized.subjectId !== null) {
    return {
      subjectOwnerId: normalized.subjectOwnerId,
      subjectId: normalized.subjectId,
    } satisfies WorkloadIdentityKey;
  }

  if (normalized.provider !== 'github' && normalized.provider !== 'gitlab') {
    return yield* invalidWorkloadInput('The workload identity is missing its immutable ids.');
  }

  const { trustedPublishing } = yield* WebConfig;
  const providerTokens = {
    githubToken: Option.getOrUndefined(trustedPublishing.githubToken),
    gitlabToken: Option.getOrUndefined(trustedPublishing.gitlabToken),
  };
  const lookup =
    normalized.provider === 'github'
      ? resolveTrustedPublisherIdentity(
          {
            provider: 'github',
            claims: {
              repository:
                typeof normalized.claims.repository === 'string'
                  ? normalized.claims.repository
                  : '',
            },
          },
          providerTokens,
        )
      : resolveTrustedPublisherIdentity(
          {
            provider: 'gitlab',
            claims: {
              project_path:
                typeof normalized.claims.project_path === 'string'
                  ? normalized.claims.project_path
                  : '',
            },
          },
          providerTokens,
        );
  const identity = yield* lookup.pipe(
    Effect.catchTag('TrustedPublisherIdentityUnresolved', (error) =>
      Effect.fail(invalidWorkloadInput(error.message)),
    ),
    Effect.catchDefect((defect) =>
      genericWorkloadFailure(
        'workload.identity.resolve_failed',
        IDENTITY_LOOKUP_FAILED_MESSAGE,
        defect,
      ),
    ),
  );
  return {
    subjectOwnerId: identity.repositoryOwnerId,
    subjectId: identity.repositoryId,
  } satisfies WorkloadIdentityKey;
});

/**
 * Identity fields that make a workload unique.
 */
export type WorkloadIdentity = {
  /**
   * OIDC provider of the workload.
   */
  readonly provider: WorkloadProvider;

  /**
   * Audience snapshot the workload requires.
   */
  readonly audience: string;

  /**
   * Immutable owner id.
   */
  readonly subjectOwnerId: string;

  /**
   * Immutable subject id.
   */
  readonly subjectId: string;

  /**
   * Canonical claims JSON.
   */
  readonly claimsJson: string;
};

/**
 * Finds another workload with the same identity, comparing stored claims in canonical form so rows
 * written before canonicalization (for example migrated CircleCI context lists) still count as
 * duplicates.
 */
export const findWorkloadWithIdentity = Effect.fn('Workloads.findWorkloadWithIdentity')(function* (
  identity: WorkloadIdentity,
  excludeWorkloadId?: string,
) {
  const candidates = yield* db('workloads.listWithIdentity', (client) =>
    Sql.rows(
      {
        id: workloads.fields.id,
        name: workloads.fields.name,
        enabled: workloads.fields.enabled,
        claimsJson: workloads.fields.claimsJson,
      },
      client`SELECT "workloads"."id",
  "workloads"."name",
  "workloads"."enabled",
  "workloads"."claims_json" AS "claimsJson"
FROM "workloads"
WHERE ${Sql.and(sql`"workloads"."provider" = ${identity.provider}`, sql`"workloads"."audience" = ${identity.audience}`, sql`"workloads"."subject_owner_id" = ${identity.subjectOwnerId}`, sql`"workloads"."subject_id" = ${identity.subjectId}`, excludeWorkloadId === undefined ? undefined : sql`"workloads"."id" <> ${excludeWorkloadId}`)}`,
    ),
  );
  const match = candidates.find((candidate) => {
    if (candidate.claimsJson === identity.claimsJson) {
      return true;
    }

    return storedClaimsJson(identity.provider, candidate.claimsJson) === identity.claimsJson;
  });
  return match === undefined
    ? null
    : ({ id: match.id, name: match.name, enabled: match.enabled === 1 } satisfies ExistingWorkload);
});

/**
 * Canonicalizes stored claims JSON, or returns null when it fails validation.
 */
function storedClaimsJson(provider: WorkloadProvider, claimsJson: string): string | null {
  try {
    return canonicalizeWorkloadClaims(provider, decodeJsonUnknown(claimsJson))?.claimsJson ?? null;
  } catch {
    return null;
  }
}

/**
 * Fails with a field-specific message for Vercel input the claim schema would reject.
 */
const assertVercelClaims = Effect.fnUntraced(function* (claims: unknown) {
  const record = new Map<string, unknown>(Predicate.isObject(claims) ? Object.entries(claims) : []);
  const ownerId = record.get('owner_id');
  if (typeof ownerId !== 'string' || !VERCEL_TEAM_ID_PATTERN.test(ownerId)) {
    return yield* invalidWorkloadInput(
      'Enter the Vercel Team ID (usually team_…) from Team Settings › General, ' +
        'or orgId in .vercel/project.json.',
    );
  }

  const projectId = record.get('project_id');
  if (typeof projectId !== 'string' || !VERCEL_PROJECT_ID_PATTERN.test(projectId)) {
    return yield* invalidWorkloadInput(
      'Enter the Vercel Project ID (prj_…) from Project Settings › General, ' +
        'or projectId in .vercel/project.json.',
    );
  }

  const environments = record.get('environments');
  if (
    !Array.isArray(environments) ||
    environments.some(
      (environment) =>
        typeof environment !== 'string' || !VERCEL_ENVIRONMENT_NAMES.has(environment),
    )
  ) {
    return yield* invalidWorkloadInput(
      'Vercel environments must be production, preview, or development.',
    );
  }

  const custom = record.get('custom_environment_ids');
  if (
    custom !== undefined &&
    (!Array.isArray(custom) ||
      custom.some((id) => typeof id !== 'string' || !VERCEL_CUSTOM_ENVIRONMENT_ID_PATTERN.test(id)))
  ) {
    return yield* invalidWorkloadInput('Custom environment IDs must look like env_….');
  }

  if (environments.length === 0 && (!Array.isArray(custom) || custom.length === 0)) {
    return yield* invalidWorkloadInput(
      'Select at least one Vercel environment or custom environment.',
    );
  }

  return undefined;
});

/**
 * Describes why provider input failed validation, using the first problem the provider reports.
 */
function configProblem(
  label: string,
  adapter: Pick<WorkloadProviderAdapter, 'describeConfigProblem'>,
  provider: WorkloadProvider,
  claims: unknown,
): string {
  const problem = adapter.describeConfigProblem({ type: provider, claims });
  if (problem === null) {
    return `Invalid ${label} configuration.`;
  }

  const field = problem.path.filter((segment) => segment !== 'claims').join('.');
  return field.length === 0
    ? `Invalid ${label} configuration: ${problem.message}`
    : `Invalid ${label} configuration: ${field}: ${problem.message}`;
}
