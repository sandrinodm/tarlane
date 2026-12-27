import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Always-empty table whose CHECK rejects every row: an abort primitive for D1 batches.
 *
 * A batch statement `INSERT INTO npm_batch_guards (reason) SELECT ... WHERE <violated condition>`
 * fails with the constraint name {@link NPM_REVISION_GUARD_CONSTRAINT} when the condition holds,
 * and D1 rolls the whole batch back. Otherwise it inserts nothing.
 */
export const npmBatchGuards = table(
  'npm_batch_guards',
  {
    /**
     * Why the guard fired (for example `revision`). Never stored.
     */
    reason: Schema.String,
  },
  [],
);

/**
 * Name of the CHECK constraint on `npm_batch_guards`.
 */
export const NPM_REVISION_GUARD_CONSTRAINT = 'npm_revision_guard';
