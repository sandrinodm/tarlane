/**
 * Workload limits and messages shared by the workload operations and the dashboard. This module
 * must stay client-safe: no server-only imports.
 */

/**
 * Longest workload name, matching the `workloads.name` CHECK.
 */
export const MAX_WORKLOAD_NAME_LENGTH = 100;

/**
 * Longest workload description, matching the `workloads.description` CHECK.
 */
export const MAX_WORKLOAD_DESCRIPTION_LENGTH = 500;

/**
 * Longest display-only label (team slug, project or repository name).
 */
export const MAX_WORKLOAD_LABEL_LENGTH = 100;

/**
 * Shortest read token lifetime in seconds (5 minutes).
 */
export const MIN_READ_TOKEN_TTL_SECONDS = 300;

/**
 * Longest read token lifetime in seconds (60 minutes).
 */
export const MAX_READ_TOKEN_TTL_SECONDS = 3600;

/**
 * Default read token lifetime in seconds (30 minutes).
 */
export const DEFAULT_READ_TOKEN_TTL_SECONDS = 1800;

/**
 * Message shown when a workload does not exist.
 */
export const WORKLOAD_NOT_FOUND_MESSAGE = 'Workload was not found.';

/**
 * Message shown when a workload was changed by someone else between loading and saving an edit. It
 * matches no field hint, so the dashboard shows it on the form.
 */
export const WORKLOAD_STALE_MESSAGE =
  'This workload was changed by someone else. Reload the page and try again.';

/**
 * Prefix of the duplicate identity message.
 */
const WORKLOAD_CONFLICT_PREFIX = 'A workload with this identity already exists: ';

/**
 * The existing workload a duplicate identity collides with.
 */
export type ExistingWorkload = {
  /**
   * Workload identifier.
   */
  id: string;

  /**
   * Display name.
   */
  name: string;

  /**
   * Whether the workload is enabled.
   */
  enabled: boolean;
};

/**
 * Builds the duplicate identity message.
 *
 * Server function errors reach the client as their message only, so the existing workload travels
 * in a machine-readable suffix.
 */
export function workloadConflictMessage(existing: ExistingWorkload): string {
  const state = existing.enabled ? 'enabled' : 'disabled';
  return `${WORKLOAD_CONFLICT_PREFIX}${existing.name} [${existing.id}|${state}]`;
}
