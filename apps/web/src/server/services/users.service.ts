import type { DatabaseClient } from '@tarlane/db/d1';
import type { QueryError } from '@tarlane/db/sql';

import { Ids } from '@tarlane/crypto';
import { userIdentities, users } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { Context, Effect, Layer, Schema } from 'effect';

import { prefixedId } from '../ids.server.ts';

/**
 * OAuth providers supported by dashboard login.
 */
export type LoginProvider = 'google' | 'github' | 'okta' | 'auth0';

/**
 * Machine-readable login failure reasons returned by login resolution.
 */
export type LoginFailureReason = 'unknown_user' | 'email_mismatch';

/**
 * Minimal user fields required for login authorization decisions.
 */
export type LoginUser = {
  /**
   * Stable user identifier.
   */
  id: string;

  /**
   * Verified allowlisted dashboard email.
   */
  email: string;
};

/**
 * Existing provider identity ownership fields.
 */
type ExistingProviderIdentity = {
  /**
   * Stable provider identity identifier.
   */
  id: string;

  /**
   * User that currently owns the provider identity.
   */
  userId: string;
};

/**
 * Text of the conflict raised when a provider identity belongs to another user.
 */
const PROVIDER_IDENTITY_CONFLICT_MESSAGE = 'Provider identity is linked to a different user';

/**
 * Text of the conflict raised when a user is pinned to another subject of the provider.
 */
const PROVIDER_SUBJECT_MISMATCH_MESSAGE =
  'User is already linked to a different account for this provider';

/**
 * Text of the conflict raised when the user's allowlisted email changed concurrently before the
 * identity could be linked.
 */
const PROVIDER_EMAIL_MISMATCH_MESSAGE = 'User email no longer matches the verified identity email';

/**
 * A provider identity cannot be linked.
 *
 * `conflict`: the provider subject belongs to a different user. `subject_mismatch`: the user
 * already has an identity for the provider with a different subject; each user is pinned to one
 * subject per provider, and an administrator must unlink the existing identity before another
 * account can sign in. `email_mismatch`: the user's allowlisted email changed concurrently before
 * the link completed.
 */
export class ProviderIdentityError extends Schema.TaggedError<ProviderIdentityError>()(
  'ProviderIdentityError',
  {
    /**
     * Which ownership rule was violated.
     */
    reason: Schema.Literals(['conflict', 'subject_mismatch', 'email_mismatch']),

    /**
     * Description of the conflict. It is logged, never shown to the user.
     */
    message: Schema.String,
  },
) {}

/**
 * Resolves whether an OAuth identity may log in as an allowlisted user.
 */
export function resolveLoginUser(input: { user: LoginUser | null | undefined; email: string }):
  | { ok: true; userId: string }
  | {
      ok: false;
      reason: LoginFailureReason;
    } {
  if (input.user === null || input.user === undefined) {
    return { ok: false, reason: 'unknown_user' };
  }

  if (input.user.email.toLowerCase() !== input.email.toLowerCase()) {
    return { ok: false, reason: 'email_mismatch' };
  }

  return { ok: true, userId: input.user.id };
}

/**
 * Input for linking or refreshing a provider identity.
 */
export type LinkUserIdentityInput = {
  /**
   * User the identity belongs to.
   */
  userId: string;

  /**
   * Login provider of the identity.
   */
  provider: LoginProvider;

  /**
   * Provider-specific subject identifier.
   */
  providerSubject: string;

  /**
   * Email address the provider reported.
   */
  email: string;

  /**
   * Whether the provider reported the email as verified.
   */
  emailVerified: boolean;

  /**
   * Provider claims kept for inspection.
   */
  providerClaims?: unknown;

  /**
   * Link time in Unix seconds.
   */
  now: number;
};

/**
 * Database query helper that converts infrastructure failures into defects.
 */
type UserQuery = <A>(
  operation: string,
  run: (client: DatabaseClient) => Effect.Effect<A, QueryError>,
) => Effect.Effect<A>;

/**
 * Finds an existing identity by provider subject.
 */
const findProviderIdentity = Effect.fnUntraced(function* (
  query: UserQuery,
  provider: LoginProvider,
  providerSubject: string,
) {
  return yield* query('userIdentities.findBySubject', (client) =>
    Sql.first(
      { id: userIdentities.fields.id, userId: userIdentities.fields.userId },
      client`SELECT "user_identities"."id", "user_identities"."user_id" AS "userId"
FROM "user_identities"
WHERE (("user_identities"."provider" = ${provider}) AND ("user_identities"."provider_subject" = ${providerSubject}))`,
    ),
  );
});

/**
 * Finds another subject pinned to this user and provider. A concurrent link of the current subject
 * is handled by the insert conflict recovery.
 */
const findPinnedIdentity = Effect.fnUntraced(function* (
  query: UserQuery,
  userId: string,
  provider: LoginProvider,
  providerSubject: string,
) {
  return yield* query('userIdentities.findByUserProvider', (client) =>
    Sql.first(
      { id: userIdentities.fields.id },
      client`SELECT "user_identities"."id"
FROM "user_identities"
WHERE (("user_identities"."user_id" = ${userId}) AND ("user_identities"."provider" = ${provider}) AND ("user_identities"."provider_subject" <> ${providerSubject}))`,
    ),
  );
});

/**
 * Validates ownership before refreshing an existing provider identity.
 */
const updateProviderIdentity = Effect.fnUntraced(function* (
  query: UserQuery,
  existing: ExistingProviderIdentity,
  input: Omit<LinkUserIdentityInput, 'provider' | 'providerSubject'>,
) {
  if (existing.userId !== input.userId) {
    return yield* new ProviderIdentityError({
      reason: 'conflict',
      message: PROVIDER_IDENTITY_CONFLICT_MESSAGE,
    });
  }

  const updated = yield* query('userIdentities.refresh', (client) =>
    Sql.rows(
      { id: userIdentities.fields.id },
      client`UPDATE "user_identities" SET "email" = ${input.email}, "email_verified" = ${input.emailVerified ? 1 : 0}, "provider_claims_json" = ${serializeProviderClaims(input.providerClaims)}, "updated_at" = ${input.now}
WHERE "user_identities"."id" = ${existing.id}
  AND EXISTS (SELECT 1 FROM "users" WHERE "users"."id" = ${input.userId} AND lower("users"."email") = ${input.email.toLowerCase()})
RETURNING "id"`,
    ),
  );
  if (updated.length === 0) {
    return yield* new ProviderIdentityError({
      reason: 'email_mismatch',
      message: PROVIDER_EMAIL_MISMATCH_MESSAGE,
    });
  }

  return existing.id;
});

/**
 * Inserts a new provider identity or resolves a concurrent insert conflict.
 */
const insertOrRecoverProviderIdentity = Effect.fnUntraced(function* (
  database: Database['Service'],
  ids: Ids['Service'],
  query: UserQuery,
  input: LinkUserIdentityInput,
) {
  const id = yield* prefixedId('idn').pipe(Effect.provideService(Ids, ids));
  const outcome = yield* database
    .query('userIdentities.insert', (client) =>
      Sql.rows(
        { id: userIdentities.fields.id },
        client`INSERT INTO "user_identities" ("id", "user_id", "provider", "provider_subject", "email", "email_verified", "provider_claims_json", "created_at", "updated_at")
SELECT ${id}, ${input.userId}, ${input.provider}, ${input.providerSubject}, ${input.email}, ${input.emailVerified ? 1 : 0}, ${serializeProviderClaims(input.providerClaims)}, ${input.now}, ${input.now}
WHERE EXISTS (SELECT 1 FROM "users" WHERE "users"."id" = ${input.userId} AND lower("users"."email") = ${input.email.toLowerCase()})
RETURNING "id"`,
      ),
    )
    .pipe(
      // Any failed insert re-checks for a concurrent link.
      Effect.catchTag('DatabaseError', (error) => Effect.succeed(error)),
    );
  if (Array.isArray(outcome)) {
    if (outcome.length === 0) {
      return yield* new ProviderIdentityError({
        reason: 'email_mismatch',
        message: PROVIDER_EMAIL_MISMATCH_MESSAGE,
      });
    }

    return id;
  }

  const failure = outcome;

  // The unique indexes on (provider, subject) and (user, provider) decide a
  // concurrent link: the same subject is a refresh, another subject is pinned out.
  const racedIdentity = yield* findProviderIdentity(query, input.provider, input.providerSubject);
  if (racedIdentity !== undefined) {
    return yield* updateProviderIdentity(query, racedIdentity, input);
  }

  const pinned = yield* findPinnedIdentity(
    query,
    input.userId,
    input.provider,
    input.providerSubject,
  );
  if (pinned === undefined) {
    return yield* Effect.die(failure);
  }

  return yield* new ProviderIdentityError({
    reason: 'subject_mismatch',
    message: PROVIDER_SUBJECT_MISMATCH_MESSAGE,
  });
});

/**
 * User lookups and provider identity linking over the dashboard database. A failed query is a
 * defect; the ownership and pinning conflicts are the typed failures.
 */
export class Users extends Context.Service<
  Users,
  {
    /**
     * Finds a user by canonical lowercase email.
     */
    readonly findByEmail: (email: string) => Effect.Effect<LoginUser | null>;

    /**
     * Links or refreshes a provider identity for a user.
     *
     * A user is pinned to the first subject linked for a provider: signing in with another subject
     * of the same provider fails with a conflict until an administrator unlinks the existing
     * identity.
     */
    readonly linkIdentity: (
      input: LinkUserIdentityInput,
    ) => Effect.Effect<string, ProviderIdentityError>;
  }
>()('@tarlane/web/Users') {
  /**
   * Users over the dashboard database.
   */
  static readonly layer: Layer.Layer<Users, never, Database | Ids> = Layer.effect(
    Users,
    Effect.gen(function* () {
      const database = yield* Database;
      const ids = yield* Ids;
      /**
       * Runs one query; a failure is a defect.
       */
      const query: UserQuery = (operation, run) =>
        database.query(operation, run).pipe(Effect.orDie);

      return Users.of({
        findByEmail: Effect.fn('Users.findByEmail')(function* (email) {
          const row = yield* query('users.findByEmail', (client) =>
            Sql.first(
              { id: users.fields.id, email: users.fields.email },
              client`SELECT "users"."id", "users"."email"
FROM "users"
WHERE "users"."email" = ${email.toLowerCase()}`,
            ),
          );
          return row ?? null;
        }),
        linkIdentity: Effect.fn('Users.linkIdentity')(function* (input) {
          const existing = yield* findProviderIdentity(
            query,
            input.provider,
            input.providerSubject,
          );
          if (existing !== undefined) {
            return yield* updateProviderIdentity(query, existing, input);
          }

          const other = yield* findPinnedIdentity(
            query,
            input.userId,
            input.provider,
            input.providerSubject,
          );
          if (other !== undefined) {
            return yield* new ProviderIdentityError({
              reason: 'subject_mismatch',
              message: PROVIDER_SUBJECT_MISMATCH_MESSAGE,
            });
          }

          return yield* insertOrRecoverProviderIdentity(database, ids, query, input);
        }),
      });
    }),
  );
}

/**
 * Serializes provider claims for storage as JSON text.
 */
function serializeProviderClaims(providerClaims: unknown): string {
  return JSON.stringify(providerClaims ?? {});
}
