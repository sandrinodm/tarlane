import type { DatabaseError } from '@tarlane/db/d1';

import { WebError } from '@/server/runtime/errors.server.ts';
import { isRevisionConflict } from '@tarlane/npm/registry';
import { Effect } from 'effect';

/**
 * Builds the failure for a package, version or tag that cannot be found.
 */
export const notFound = (message: string) => new WebError({ reason: 'not_found', message });

/**
 * Failure for a package name that has no package row.
 */
export const packageNotFound = () => notFound('Package not found');

/**
 * Ask the operator to review a package that changed while the action was running.
 */
export function removalFailure(error: DatabaseError) {
  return isRevisionConflict(error.cause)
    ? Effect.fail(
        new WebError({
          reason: 'conflict',
          message: 'The package changed. Refresh and try again.',
        }),
      )
    : Effect.die(error);
}
