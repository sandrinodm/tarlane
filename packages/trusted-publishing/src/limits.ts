/**
 * Capacity limits of workloads, shared by the dashboard and the registry (`npm trust`) so both
 * enforce the same numbers.
 */

/**
 * Most workloads one installation may have.
 */
export const MAX_WORKLOADS = 500;

/**
 * Longest canonical `claims_json` of a workload, matching the `workloads.claims_json` CHECK.
 */
export const MAX_WORKLOAD_CLAIMS_JSON_LENGTH = 4000;

/**
 * Most grants one workload may hold.
 */
export const MAX_GRANTS_PER_WORKLOAD = 200;

/**
 * Most direct publish grants one package may have, matching npm's trusted publisher limit.
 */
export const MAX_PUBLISH_GRANTS_PER_PACKAGE = 10;
