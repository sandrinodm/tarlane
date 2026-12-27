import { createHash } from 'node:crypto';

/**
 * Matches each character that an Analytics Engine dataset label cannot contain.
 */
const NON_LABEL_CHARACTER_PATTERN = /[^a-z0-9_]/g;

/**
 * Longest stage label kept in the dataset name, in characters, so the full name stays short.
 */
const MAX_STAGE_LABEL_CHARACTERS = 24;

/**
 * Leading hex characters of the stage digest that make the dataset name unique.
 */
const STAGE_DIGEST_HEX_CHARACTERS = 16;

/**
 * Isolates account-wide Analytics Engine data by deployment stage. The hash preserves distinct
 * stages when punctuation or case normalizes identically.
 */
export function npmDownloadsDatasetName(stage: string): string {
  const label = stage
    .toLowerCase()
    .replaceAll(NON_LABEL_CHARACTER_PATTERN, '_')
    .slice(0, MAX_STAGE_LABEL_CHARACTERS);
  const digest = createHash('sha256')
    .update(stage)
    .digest('hex')
    .slice(0, STAGE_DIGEST_HEX_CHARACTERS);
  return `tarlane_npm_${label}_${digest}`;
}
