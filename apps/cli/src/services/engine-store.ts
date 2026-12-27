import type * as State from 'alchemy/State';

import { Effect, Predicate } from 'effect';

import type { DeploymentRecord } from '../schemas.ts';
import type { PersistedResourceRow, PersistedStageSnapshot } from './engine-state.ts';

import { CliOperatorError } from '../errors.ts';
import { TARLANE_LOGICAL_IDS, TARLANE_STACK_NAME } from '../stack/stack.ts';

/**
 * Safely reads a non-empty string property from an untyped object.
 */
function readAttrString(container: unknown, key: string): string | undefined {
  if (!Predicate.isObject(container) || !Predicate.hasProperty(container, key)) {
    return undefined;
  }

  const value = container[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Verifies that a decoded `DeploymentRecord` agrees with the expected account, stage, and persisted
 * storage/Worker resource attributes in the same state store.
 */
export function findPersistedRecordMismatches(params: {
  readonly record: DeploymentRecord;
  readonly expectedAccountId?: string | undefined;
  readonly expectedStage?: string | undefined;
  readonly resources: ReadonlyArray<PersistedResourceRow>;
}): ReadonlyArray<string> {
  const mismatches: Array<string> = [];
  const { record, expectedAccountId, expectedStage, resources } = params;
  if (
    expectedAccountId !== undefined &&
    record.accountId.toLowerCase() !== expectedAccountId.toLowerCase()
  ) {
    mismatches.push(
      `Persisted deployment record belongs to account "${record.accountId}", not "${expectedAccountId}".`,
    );
  }

  if (expectedStage !== undefined && record.stage !== expectedStage) {
    mismatches.push(
      `Persisted deployment record belongs to stage "${record.stage}", not "${expectedStage}".`,
    );
  }

  /**
   * Reads a string attribute from the persisted row matching `logicalId`.
   */
  const attrStr = (logicalId: string, key: string) =>
    readAttrString(resources.find((row) => row.logicalId === logicalId)?.attr, key);
  const persistedDbId = attrStr(TARLANE_LOGICAL_IDS.database, 'databaseId');
  if (persistedDbId !== undefined && persistedDbId !== record.resources.databaseId) {
    mismatches.push(
      `Persisted Registry databaseId (${persistedDbId}) disagrees with deployment record (${record.resources.databaseId}).`,
    );
  }

  const persistedBucket = attrStr(TARLANE_LOGICAL_IDS.bucket, 'bucketName');
  if (persistedBucket !== undefined && persistedBucket !== record.resources.bucketName) {
    mismatches.push(
      `Persisted Artifacts bucketName (${persistedBucket}) disagrees with deployment record (${record.resources.bucketName}).`,
    );
  }

  for (const check of [
    { logicalId: TARLANE_LOGICAL_IDS.npmRegistry, expectedName: record.resources.npmWorkerName },
    {
      logicalId: TARLANE_LOGICAL_IDS.dockerRegistry,
      expectedName: record.resources.dockerWorkerName,
    },
    { logicalId: TARLANE_LOGICAL_IDS.web, expectedName: record.resources.webWorkerName },
  ]) {
    const persistedWorkerName = attrStr(check.logicalId, 'workerName');
    if (persistedWorkerName !== undefined && persistedWorkerName !== check.expectedName) {
      mismatches.push(
        `Persisted ${check.logicalId} workerName (${persistedWorkerName}) disagrees with deployment record (${check.expectedName}).`,
      );
    }
  }

  return mismatches;
}

/**
 * Collects the attributes of every older copy in the replacement chain of a saved resource.
 */
function readReplacedAttrs(state: State.PersistedState | undefined): ReadonlyArray<unknown> {
  const attrs: Array<unknown> = [];
  let current: State.PersistedState | undefined = state;
  while (
    current !== undefined &&
    'status' in current &&
    (current.status === 'replacing' || current.status === 'replaced')
  ) {
    current = current.old;
    attrs.push(current.attr);
  }

  return attrs;
}

/**
 * Reads persisted stack output and every resource/action row for `(Tarlane, stage)` from an open
 * Alchemy `StateService`.
 */
export const readStageStateFromStore = Effect.fnUntraced(function* (
  store: State.StateService,
  stage: string,
): Effect.fn.Return<PersistedStageSnapshot, CliOperatorError> {
  const [output, fqns] = yield* Effect.all(
    [
      store.getOutput({ stack: TARLANE_STACK_NAME, stage }),
      store.list({ stack: TARLANE_STACK_NAME, stage }),
    ],
    { concurrency: 2 },
  ).pipe(
    Effect.mapError(
      (error) =>
        new CliOperatorError({
          reason: 'state_error',
          message: `Could not read Tarlane stage "${stage}" state: ${error.message}`,
        }),
    ),
  );
  const resources = yield* Effect.forEach(
    fqns,
    (fqn) =>
      store.get({ stack: TARLANE_STACK_NAME, stage, fqn }).pipe(
        Effect.map((state): PersistedResourceRow => {
          const kind =
            state !== undefined && 'kind' in state && state.kind === 'action'
              ? 'action'
              : 'resource';
          return {
            fqn,
            logicalId: state !== undefined && 'logicalId' in state ? state.logicalId : fqn,
            kind,
            status: state !== undefined && 'status' in state ? state.status : undefined,
            instanceId:
              state !== undefined && 'instanceId' in state && typeof state.instanceId === 'string'
                ? state.instanceId
                : undefined,
            attr: state !== undefined && 'attr' in state ? state.attr : undefined,
            replacedAttrs: readReplacedAttrs(state),
          };
        }),
        Effect.mapError(
          (error) =>
            new CliOperatorError({
              reason: 'state_error',
              message: `Could not read persisted resource "${fqn}" for stage "${stage}": ${error.message}`,
            }),
        ),
      ),
    { concurrency: 4 },
  );
  return { output, resources };
});
