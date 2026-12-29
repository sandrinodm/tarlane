import type { HttpClient } from 'effect/http';

import * as Cloudflare from '@alchemy.run/cloudflare';
import { Effect, Schema } from 'effect';
import { FetchHttpClient, HttpClientRequest } from 'effect/http';

import type { ResolvedCloudflareTarget } from './auth.ts';

import { CliOperatorError, safeErrorMessage } from '../errors.ts';
import { TARLANE_STATE_STORE } from '../stack/stack.ts';

/**
 * State store version that the pinned `@alchemy.run/cloudflare` reads and deploys. The package does
 * not export it; `state-store.spec.ts` compares it with the installed source.
 */
export const EXPECTED_STATE_STORE_VERSION = 9;

/**
 * Binding in which Alchemy records the version of a deployed state store.
 */
const VERSION_BINDING = 'ALCHEMY_STATE_STORE_VERSION';

/**
 * Cloudflare API v4 base URL.
 */
const CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4';

/**
 * Whether an account has Tarlane's state store, and whether this CLI can use it.
 */
export type StateStoreStatus =
  | { readonly kind: 'absent' }
  | { readonly kind: 'current' }
  | { readonly kind: 'outdated' | 'newer'; readonly version: number };

/**
 * The part of a Worker's settings that identifies a state store.
 */
const WorkerSettings = Schema.Struct({
  /**
   * Cloudflare's response envelope.
   */
  result: Schema.Struct({
    /**
     * Bindings of the deployed Worker.
     */
    bindings: Schema.Array(
      Schema.Struct({
        /**
         * Binding name.
         */
        name: Schema.String,

        /**
         * Value of a plain text binding.
         */
        text: Schema.optional(Schema.String),
      }),
    ),
  }),
});

/**
 * Alchemy state layer for Tarlane's own store in one account.
 */
export function tarlaneStateStore(accountId: string) {
  return Cloudflare.state({ accountId, workerName: TARLANE_STATE_STORE });
}

/**
 * Compares the version recorded on the Worker with the one this CLI uses. A Worker without a
 * version is not a state store, and deploying over it would destroy it.
 */
function classifyStateStore(settings: unknown): StateStoreStatus | undefined {
  const decoded = Schema.decodeUnknownOption(WorkerSettings)(settings);
  if (decoded._tag === 'None') {
    return undefined;
  }

  const recorded = decoded.value.result.bindings.find(({ name }) => name === VERSION_BINDING)?.text;
  if (recorded === undefined || !/^\d+$/u.test(recorded)) {
    return undefined;
  }

  const version = Number(recorded);
  if (version === EXPECTED_STATE_STORE_VERSION) {
    return { kind: 'current' };
  }

  return { kind: version < EXPECTED_STATE_STORE_VERSION ? 'outdated' : 'newer', version };
}

/**
 * Reads the status of the account's Tarlane state store without creating or updating it. Only HTTP
 * 404 means absent; redirects, auth denials, rate limits, and 5xx responses fail closed.
 */
export const liveReadStateStore = Effect.fnUntraced(function* (
  client: HttpClient.HttpClient,
  target: ResolvedCloudflareTarget,
): Effect.fn.Return<StateStoreStatus, CliOperatorError> {
  const headers = yield* target.getAuthHeaders;
  let request = HttpClientRequest.get(
    `${CLOUDFLARE_API_BASE}/accounts/${encodeURIComponent(target.accountId)}/workers/scripts/${TARLANE_STATE_STORE}/settings`,
  );
  for (const [key, value] of Object.entries(headers)) {
    request = HttpClientRequest.setHeader(request, key, value);
  }

  const response = yield* client.execute(request).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'manual' }),
    Effect.mapError(
      (error) =>
        new CliOperatorError({
          reason: 'state_error',
          message: `Could not check Cloudflare state store presence: ${safeErrorMessage(error, 'network error')}.`,
        }),
    ),
  );
  if (response.status >= 300 && response.status < 400) {
    return yield* new CliOperatorError({
      reason: 'state_error',
      message: `Cloudflare API returned unexpected redirect (${response.status}) while checking state store.`,
    });
  }

  if (response.status === 401 || response.status === 403) {
    return yield* new CliOperatorError({
      reason: 'auth_failed',
      message: `Cloudflare API denied access (HTTP ${response.status}) while checking state store.`,
    });
  }

  if (response.status === 404) {
    return { kind: 'absent' };
  }

  if (response.status < 200 || response.status >= 300) {
    return yield* new CliOperatorError({
      reason: 'state_error',
      message: `Cloudflare API returned HTTP ${response.status} while checking state store presence.`,
    });
  }

  const settings = yield* response.json.pipe(Effect.orElseSucceed(() => undefined));
  const status = classifyStateStore(settings);
  if (status === undefined) {
    return yield* new CliOperatorError({
      reason: 'state_error',
      message: `The Worker "${TARLANE_STATE_STORE}" in account ${target.accountId} doesn't record a state store version.`,
      guidance:
        'It may be an unrelated Worker, so nothing was changed. Check it in the Cloudflare dashboard, ' +
        'and rename or delete it if it does not belong to Tarlane.',
    });
  }

  return status;
});

/**
 * Fails when this CLI cannot read a store of this version.
 */
export const assertUsableStateStore = Effect.fnUntraced(function* (
  status: StateStoreStatus,
): Effect.fn.Return<void, CliOperatorError> {
  if (status.kind === 'newer') {
    return yield* new CliOperatorError({
      reason: 'state_error',
      message: `The state store "${TARLANE_STATE_STORE}" has version ${status.version}, newer than the version ${EXPECTED_STATE_STORE_VERSION} this CLI uses. Nothing was changed.`,
      guidance: 'Use the @tarlane/cli release that updated the store, or a later one.',
    });
  }

  if (status.kind === 'outdated') {
    return yield* new CliOperatorError({
      reason: 'state_error',
      message: `The state store "${TARLANE_STATE_STORE}" has version ${status.version}, older than the version ${EXPECTED_STATE_STORE_VERSION} this CLI uses. Nothing was changed.`,
      guidance:
        'Run `tarlane upgrade` or `tarlane deploy` without --dry-run. Both ask before they update the store.',
    });
  }

  return undefined;
});
