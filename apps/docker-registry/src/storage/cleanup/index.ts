import { maintenanceStep } from '@tarlane/workers';
import { Effect, Ref } from 'effect';

import { DockerConfig } from '../../runtime/config.ts';
import { nowSeconds } from '../../runtime/time.ts';
import { reconcileDockerObjects } from '../objects/reconciliation.ts';
import {
  cleanupBearerSessions,
  cleanupFailedPushAttempts,
  deleteUnlinkedBlobs,
  purgeDeletedManifests,
  unlinkUnreferencedBlobs,
} from './gc.ts';
import { drainObjectDeletions } from './objects.ts';
import { sweepWritePrefixes } from './sweeps.ts';
import {
  abortEndedMultipartUploads,
  cleanPendingUploads,
  cleanupExpiredUploads,
  flagUnregisteredEndedUploads,
  OBJECT_DELETION_GRACE_SECONDS,
} from './uploads.ts';

export { OBJECT_DELETION_GRACE_SECONDS };

/**
 * Most R2 objects one scheduled run deletes for uploads and the deletion queue together. R2 takes
 * 1,000 keys per delete call, so this keeps a run to a handful of R2 requests (the listing calls
 * come on top) however many chunks expired uploads hold. What a run leaves stays queued, and the
 * next run picks it up: deleted objects are gone, so no cursor needs saving.
 */
const OBJECT_BUDGET_PER_RUN = 5000;

/**
 * Counts reported by one cleanup run.
 */
type DockerCleanupResult = {
  /**
   * Expired uploads whose temporary chunks were deleted.
   */
  expiredUploads: number;

  /**
   * Ended sessions that code from before durable cleanup ended (generation zero) and that this run
   * flagged for the deletion of their objects. Nonzero only while such code still served requests
   * after the migration.
   */
  flaggedUploads: number;

  /**
   * R2 multipart uploads of ended sessions this run aborted (or found already gone), freeing parts
   * that are not visible as objects.
   */
  abortedMultipartUploads: number;

  /**
   * Expired bearer session rows removed.
   */
  bearerSessions: number;

  /**
   * Failed push attempts removed after the retention window.
   */
  failedPushAttempts: number;

  /**
   * Soft-deleted manifests purged from D1 and R2.
   */
  purgedManifests: number;

  /**
   * Repository blob links removed because no manifest references them.
   */
  unlinkedBlobs: number;

  /**
   * Blobs deleted because no repository links them.
   */
  deletedBlobs: number;

  /**
   * Upload sessions whose temporary objects were fully deleted this run.
   */
  cleanedUploads: number;

  /**
   * R2 objects deleted from the deletion queue this run.
   */
  deletedObjects: number;

  /**
   * Prefix-sweep rows whose chunk prefix this run listed empty: sessions whose row is gone, swept
   * because a write marker of theirs had been retired, and the final sweep a writer lifetime plus
   * one grace after a first sweep.
   */
  orphanedUploads: number;

  /**
   * Unreferenced Docker R2 objects the reconciliation listed and deleted: late puts that landed
   * after their tombstones retired, or leaks. Nonzero values are worth alerting on.
   */
  reconciledObjects: number;
};

/**
 * Runs scheduled Docker registry maintenance.
 *
 * Expired uploads, cancelled upload remnants and bearer sessions are always cleaned. Only
 * `DOCKER_ENABLE_DELETE` enables collection of previously published content.
 *
 * `at` overrides the run time in Unix seconds; it defaults to the current `Clock` time.
 */
export const runDockerCleanup = Effect.fn('runDockerCleanup')(function* (at?: number) {
  const now = at ?? (yield* nowSeconds);
  const { enableDelete } = yield* DockerConfig;
  // Steps are independent: one failing must not stop the others.
  const failedSteps: Array<string> = [];
  const expiredUploads = yield* maintenanceStep(
    'expiredUploads',
    cleanupExpiredUploads(now),
    0,
    failedSteps,
  );
  const flaggedUploads = yield* maintenanceStep(
    'unregisteredUploads',
    flagUnregisteredEndedUploads(),
    0,
    failedSteps,
  );
  const abortedMultipartUploads = yield* maintenanceStep(
    'multipartUploads',
    abortEndedMultipartUploads(now),
    0,
    failedSteps,
  );
  const bearerSessions = yield* maintenanceStep(
    'bearerSessions',
    cleanupBearerSessions(now),
    0,
    failedSteps,
  );
  const failedPushAttempts = yield* maintenanceStep(
    'failedPushAttempts',
    cleanupFailedPushAttempts(now),
    0,
    failedSteps,
  );
  const result: DockerCleanupResult = {
    expiredUploads,
    flaggedUploads,
    abortedMultipartUploads,
    bearerSessions,
    failedPushAttempts,
    purgedManifests: 0,
    unlinkedBlobs: 0,
    deletedBlobs: 0,
    cleanedUploads: 0,
    deletedObjects: 0,
    orphanedUploads: 0,
    reconciledObjects: 0,
  };
  if (enableDelete) {
    // Each garbage collection stage only acts on rows the previous stages have
    // already settled, so a failed stage leaves work for the next run.
    result.purgedManifests = yield* maintenanceStep(
      'purgeManifests',
      purgeDeletedManifests(now),
      0,
      failedSteps,
    );
    result.unlinkedBlobs = yield* maintenanceStep(
      'unlinkBlobs',
      unlinkUnreferencedBlobs(now),
      0,
      failedSteps,
    );
  }

  // Recording a verified upload can precede cancellation or expiry. Such
  // blobs have no repository link, even when user deletes are disabled.
  result.deletedBlobs = yield* maintenanceStep(
    'deleteBlobs',
    deleteUnlinkedBlobs(now, enableDelete),
    0,
    failedSteps,
  );

  // Object deletions run last, after the steps that queue them, and always:
  // replaced manifest objects are queued by pushes even when deletes are off.
  const budget = yield* Ref.make(OBJECT_BUDGET_PER_RUN);
  result.reconciledObjects = yield* maintenanceStep(
    'objectReconciliation',
    reconcileDockerObjects(now, budget),
    0,
    failedSteps,
  );
  result.cleanedUploads = yield* maintenanceStep(
    'pendingUploads',
    cleanPendingUploads(now, budget),
    0,
    failedSteps,
  );
  result.deletedObjects = yield* maintenanceStep(
    'objectDeletions',
    drainObjectDeletions(now, budget),
    0,
    failedSteps,
  );
  result.orphanedUploads = yield* maintenanceStep(
    'writePrefixSweeps',
    sweepWritePrefixes(now, budget),
    0,
    failedSteps,
  );

  // Warn when a step failed so alerting on log level catches partial runs.
  yield* (failedSteps.length === 0 ? Effect.logInfo : Effect.logWarning)(
    'docker cleanup finished',
  ).pipe(Effect.annotateLogs({ event: 'docker.cleanup.finished', ...result, failedSteps }));
  return result;
});
