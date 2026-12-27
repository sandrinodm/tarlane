import { isPublicHostname } from '@tarlane/net';
import { DateTime, Schema } from 'effect';

import type { HookRow } from './model.ts';

import { RegistryError } from '../../runtime/errors.ts';
import { HookInput, HookUpdateInput, MAX_HOOK_ENDPOINT_LENGTH } from './input.ts';

/**
 * Placeholder returned for the write-only webhook signing secret.
 */
export const REDACTED_HOOK_SECRET = '[redacted]';

/**
 * Reason returned when a hook endpoint is not a public https URL without credentials.
 */
export const INVALID_ENDPOINT_REASON =
  'hook endpoint must be a public https URL without credentials';

/**
 * A lowercased scope name: `@`, then letters, digits, dots, underscores, tildes or dashes.
 */
export const SCOPE_NAME_PATTERN = /^@[a-z0-9][a-z0-9._~-]*$/;

/**
 * The trailing dot of a fully qualified hostname.
 */
const TRAILING_DOT_PATTERN = /\.$/;

/**
 * Decodes an `npm hook add` body, or none when it does not fit.
 */
export const parseHookInput = Schema.decodeUnknownOption(HookInput);

/**
 * Decodes an `npm hook update` body, or none when it does not fit.
 */
export const parseHookUpdateInput = Schema.decodeUnknownOption(HookUpdateInput);

/**
 * Origin of an endpoint for logs, never its path or query.
 */
export function endpointOrigin(endpoint: string): string {
  try {
    return new URL(endpoint).origin;
  } catch {
    return 'invalid';
  }
}

/**
 * Whether a string is an acceptable hook endpoint: an absolute https URL on a public hostname,
 * without embedded credentials.
 */
export function isHttpsUrl(value: string): boolean {
  if (value.length > MAX_HOOK_ENDPOINT_LENGTH) {
    return false;
  }

  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      url.username === '' &&
      url.password === '' &&
      isPublicHostname(url.hostname.toLowerCase().replace(TRAILING_DOT_PATTERN, ''))
    );
  } catch {
    return false;
  }
}

/**
 * Milliseconds in one second, for turning a stored Unix timestamp into a `Date`.
 */
const MILLISECONDS_PER_SECOND = 1000;

/**
 * Hook object in the shape `npm hook` prints.
 */
type NpmHook = {
  /**
   * Hook identifier.
   */
  id: string;

  /**
   * Name of the token that manages the hook.
   */
  username: string;

  /**
   * Package or scope the hook watches.
   */
  name: string;

  /**
   * URL deliveries are posted to.
   */
  endpoint: string;

  /**
   * Fixed placeholder for the write-only signing secret.
   */
  secret: typeof REDACTED_HOOK_SECRET;

  /**
   * Target kind.
   */
  type: 'package' | 'scope';

  /**
   * Creation time.
   */
  created: string;

  /**
   * Last update time.
   */
  updated: string;

  /**
   * Whether the hook was removed.
   */
  deleted: boolean;

  /**
   * Whether any delivery was attempted.
   */
  delivered: boolean;

  /**
   * Time of the last delivery attempt.
   */
  last_delivery: string | null;

  /**
   * HTTP status of the last delivery, 0 when it failed.
   */
  response_code: number;

  /**
   * Hook status; always active.
   */
  status: 'active';
};

/**
 * Converts a stored row to npm's hook object.
 */
export function toNpmHook(row: HookRow, username: string): NpmHook {
  return {
    id: row.id,
    username,
    name: row.name,
    endpoint: row.endpoint,
    secret: REDACTED_HOOK_SECRET,
    type: row.type,
    created: DateTime.formatIso(DateTime.makeUnsafe(row.createdAt * MILLISECONDS_PER_SECOND)),
    updated: DateTime.formatIso(DateTime.makeUnsafe(row.updatedAt * MILLISECONDS_PER_SECOND)),
    deleted: false,
    delivered: row.lastDeliveryAt !== null,
    last_delivery:
      row.lastDeliveryAt === null
        ? null
        : DateTime.formatIso(DateTime.makeUnsafe(row.lastDeliveryAt * MILLISECONDS_PER_SECOND)),
    response_code: row.lastResponseCode ?? 0,
    status: 'active',
  };
}

/**
 * 400 failure for invalid hook requests.
 */
export function invalidHook(reason: string): RegistryError {
  return RegistryError.create(400, 'invalid_request', reason, 'E_HOOK_INVALID');
}
