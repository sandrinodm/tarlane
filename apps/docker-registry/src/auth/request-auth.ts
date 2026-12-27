import type { Hashing } from '@tarlane/crypto';
import type { Database, DatabaseError } from '@tarlane/db/d1';

import { Context, Effect, Option, Ref } from 'effect';

import type { AuthenticatedBearer, MemberRepositoryGrant } from './bearer.ts';

import { authenticateBearer, queryMemberGrants, reauthenticateBearer } from './bearer.ts';

/**
 * Authentication facts about the request being handled, each resolved at most once per request no
 * matter how many handlers and gates ask.
 *
 * Provided per request, next to `BackgroundWork`, by the route bridge. It is request-scoped state,
 * never shared between requests, so it is safe next to the rule that runtime layers hold no
 * in-flight shared work.
 */
export class RequestAuth extends Context.Service<
  RequestAuth,
  {
    /**
     * The authenticated bearer for this request, or null when it carries none that is valid. A
     * failed lookup is not remembered, so a later call retries.
     */
    readonly bearer: Effect.Effect<AuthenticatedBearer | null, DatabaseError>;

    /**
     * Repository grants of the bearer's owner. Ownerless credentials and requests without a bearer
     * hold none.
     */
    readonly memberGrants: Effect.Effect<Array<MemberRepositoryGrant>, DatabaseError>;

    /**
     * Checks the request's bearer against D1 again and forgets the grants loaded so far, so a write
     * that spent time reading its body observes a revocation, a demotion or a removed grant.
     */
    readonly refresh: Effect.Effect<AuthenticatedBearer | null, DatabaseError>;
  }
>()('@tarlane/docker-registry/RequestAuth') {}

/**
 * Builds the `RequestAuth` of one request.
 *
 * The returned effects carry the services captured here, so callers need no more than the service
 * itself. Results are remembered only when the lookup succeeded.
 *
 * It is `Effect.fnUntraced` on purpose: it runs once for every request, inside the request's span,
 * and a span of its own would only add a level to each trace.
 */
export const makeRequestAuth = Effect.fnUntraced(function* (request: Request) {
  const context = yield* Effect.context<Database | Hashing>();
  const bearerResult = yield* Ref.make(Option.none<AuthenticatedBearer | null>());
  const grantsResult = yield* Ref.make(Option.none<Array<MemberRepositoryGrant>>());

  const bearer = Effect.gen(function* () {
    const known = yield* Ref.get(bearerResult);
    if (Option.isSome(known)) {
      return known.value;
    }

    const found = yield* authenticateBearer(request.headers.get('Authorization'), request);
    yield* Ref.set(bearerResult, Option.some(found));
    return found;
  }).pipe(Effect.provideContext(context));

  const memberGrants = Effect.gen(function* () {
    const known = yield* Ref.get(grantsResult);
    if (Option.isSome(known)) {
      return known.value;
    }

    const current = yield* bearer;
    if (current === null || current.ownerUserId === null) {
      return [];
    }

    const grants = yield* queryMemberGrants(current.ownerUserId);
    yield* Ref.set(grantsResult, Option.some(grants));
    return grants;
  }).pipe(Effect.provideContext(context));

  const refresh = Effect.gen(function* () {
    const current = yield* bearer;
    const found = current === null ? null : yield* reauthenticateBearer(current, request);
    yield* Ref.set(grantsResult, Option.none());
    yield* Ref.set(bearerResult, Option.some(found));
    return found;
  }).pipe(Effect.provideContext(context));
  return RequestAuth.of({ bearer, memberGrants, refresh });
});

/**
 * Authenticates the bearer token on the incoming request, or returns null. The lookup runs once per
 * request.
 */
export const authenticateIncomingBearer = RequestAuth.use((auth) => auth.bearer);

/**
 * Loads the repository grants of the request's bearer, once per request.
 */
export const loadMemberGrants = RequestAuth.use((auth) => auth.memberGrants);
