import type { HttpClientResponse } from 'effect/http';

import { Effect, Redacted, Schema } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';

import type { TrustedPublisherIdentity, TrustedPublisherIdentityInput } from './identity.ts';

import {
  githubRepositoryUrl,
  gitLabProjectUrl,
  isIdentityClaimSafe,
  privateRepositoryMessage,
  resolveFailureMessage,
  resolverUserAgent,
} from './identity.ts';

/**
 * The provider API could not tell us the repository's immutable ids. `message` is safe to show to
 * users.
 */
export class TrustedPublisherIdentityUnresolved extends Schema.TaggedError<TrustedPublisherIdentityUnresolved>()(
  'TrustedPublisherIdentityUnresolved',
  {
    /**
     * `not_found_or_private`: the API answered 401, 403 or 404; `transport`: the request could not
     * be made; `status`: any other non-2xx answer (redirects included); `invalid_body`: the answer
     * was not the expected repository JSON; `invalid_claim`: the repository or project claim is not
     * well formed, so no request was made.
     */
    reason: Schema.Literals([
      'not_found_or_private',
      'transport',
      'status',
      'invalid_body',
      'invalid_claim',
    ]),

    /**
     * User-facing failure text.
     */
    message: Schema.String,
  },
) {}

/**
 * Optional provider API tokens that let identity lookups see private repositories and avoid
 * anonymous rate limits. Blank tokens are ignored.
 */
export type TrustedPublisherIdentityTokens = {
  /**
   * Token sent as `Authorization: Bearer` to api.github.com.
   */
  githubToken?: Redacted.Redacted | undefined;

  /**
   * Token sent as `PRIVATE-TOKEN` to gitlab.com.
   */
  gitlabToken?: Redacted.Redacted | undefined;
};

/**
 * A positive provider id: a safe integer, or a decimal string without leading zeros.
 */
const PositiveId = Schema.Union([
  Schema.Int.check(Schema.isGreaterThan(0)),
  Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/)),
]);

/**
 * The parts of a GitHub repository answer that hold the immutable ids. Other keys are ignored.
 */
const GitHubRepository = Schema.Struct({
  /**
   * Immutable GitHub repository identifier.
   */
  id: PositiveId,

  /**
   * Repository owner object containing the immutable owner identifier.
   */
  owner: Schema.Struct({
    /**
     * Immutable GitHub user or organization identifier.
     */
    id: PositiveId,
  }),
});

/**
 * The parts of a GitLab project answer that hold the immutable ids. Other keys are ignored.
 */
const GitLabProject = Schema.Struct({
  /**
   * Immutable GitLab project identifier.
   */
  id: PositiveId,

  /**
   * Project namespace object containing the immutable namespace identifier.
   */
  namespace: Schema.Struct({
    /**
     * Immutable GitLab user or group namespace identifier.
     */
    id: PositiveId,
  }),
});

/**
 * Provider API requests must never follow a redirect, so credentials are not forwarded to another
 * location. Fetch-based clients enforce it with this option; the status check in
 * {@link resolveTrustedPublisherIdentity} turns the 3xx answer it returns into a failure, and covers
 * every other client. `redirect: 'error'` would be the stricter option but workerd rejects it.
 */
const refuseRedirects = {
  /**
   * Makes `fetch` return the redirect answer instead of following it.
   */
  redirect: 'manual',
} satisfies RequestInit;

/**
 * HTTP statuses that mean the repository is missing or not visible to the token: unauthorized,
 * forbidden and not found. Each one maps to the private-repository failure instead of the generic
 * one.
 */
const NOT_FOUND_OR_PRIVATE_STATUSES: ReadonlySet<number> = new Set([401, 403, 404]);

/**
 * First status code of the 2xx success range.
 */
const SUCCESS_STATUS_MIN = 200;

/**
 * First status code above the 2xx success range.
 */
const SUCCESS_STATUS_LIMIT = 300;

/**
 * Builds the failure for a reason; the message defaults to the generic text.
 */
function unresolvedIdentity(
  reason: TrustedPublisherIdentityUnresolved['reason'],
  message = resolveFailureMessage,
): TrustedPublisherIdentityUnresolved {
  return new TrustedPublisherIdentityUnresolved({ reason, message });
}

/**
 * Resolves immutable provider ids from public repository claims.
 *
 * Redirects are never followed: a 3xx answer is a failure, so tokens stay with the provider API.
 * Pass tokens to see private repositories.
 */
export const resolveTrustedPublisherIdentity = Effect.fn(
  'TrustedPublishing.resolveTrustedPublisherIdentity',
)(function* (input: TrustedPublisherIdentityInput, tokens: TrustedPublisherIdentityTokens = {}) {
  yield* Effect.annotateCurrentSpan('provider', input.provider);

  if (!isIdentityClaimSafe(input)) {
    return yield* unresolvedIdentity('invalid_claim');
  }

  const client = yield* HttpClient.HttpClient;
  const response = yield* client.execute(requestFor(input, tokens)).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, refuseRedirects),
    // Trace headers would hand internal ids to the provider API.
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.mapError(() => unresolvedIdentity('transport')),
  );
  if (NOT_FOUND_OR_PRIVATE_STATUSES.has(response.status)) {
    return yield* unresolvedIdentity(
      'not_found_or_private',
      privateRepositoryMessage(input.provider),
    );
  }

  if (response.status < SUCCESS_STATUS_MIN || response.status >= SUCCESS_STATUS_LIMIT) {
    return yield* unresolvedIdentity('status');
  }

  return yield* decodeIdentity(input, response).pipe(
    Effect.mapError(() => unresolvedIdentity('invalid_body')),
  );
});

/**
 * Builds the provider API request, with the token attached only when it is not blank.
 */
function requestFor(input: TrustedPublisherIdentityInput, tokens: TrustedPublisherIdentityTokens) {
  const configuredToken = input.provider === 'github' ? tokens.githubToken : tokens.gitlabToken;
  const token = configuredToken?.pipe(Redacted.value).trim();
  if (input.provider === 'github') {
    return HttpClientRequest.get(githubRepositoryUrl(input.claims.repository)).pipe(
      HttpClientRequest.setHeaders({
        Accept: 'application/vnd.github+json',
        'User-Agent': resolverUserAgent,
      }),
      token ? HttpClientRequest.bearerToken(token) : (request) => request,
    );
  }

  return HttpClientRequest.get(gitLabProjectUrl(input.claims.project_path)).pipe(
    HttpClientRequest.setHeaders({ Accept: 'application/json', 'User-Agent': resolverUserAgent }),
    token ? HttpClientRequest.setHeader('PRIVATE-TOKEN', token) : (request) => request,
  );
}

/**
 * Reads the immutable repository and owner ids from a provider answer.
 */
const decodeIdentity = Effect.fnUntraced(function* (
  input: TrustedPublisherIdentityInput,
  response: HttpClientResponse.HttpClientResponse,
) {
  const json = yield* response.json;
  if (input.provider === 'github') {
    const repository = yield* Schema.decodeUnknownEffect(GitHubRepository)(json);
    return identityOf(repository.id, repository.owner.id);
  }

  const project = yield* Schema.decodeUnknownEffect(GitLabProject)(json);
  return identityOf(project.id, project.namespace.id);
});

/**
 * Renders provider ids as the strings the registry stores.
 */
function identityOf(
  repositoryId: number | string,
  repositoryOwnerId: number | string,
): TrustedPublisherIdentity {
  return { repositoryId: String(repositoryId), repositoryOwnerId: String(repositoryOwnerId) };
}
