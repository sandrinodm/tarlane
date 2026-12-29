import { Effect } from 'effect';

import type { ResolvedCloudflareTarget } from '../services/auth.ts';

import { CliOperatorError } from '../errors.ts';
import { OperatorConsole } from '../services/console.ts';
import { DeploymentEngine } from '../services/engine.ts';
import { EXPECTED_STATE_STORE_VERSION } from '../services/state-store.ts';
import { TARLANE_STATE_STORE } from '../stack/stack.ts';
import { confirmChange } from './shared.ts';

/**
 * Discloses and confirms initial Cloudflare state store bootstrap when absent.
 */
export const ensureStateStoreBootstrapped = Effect.fnUntraced(function* (params: {
  readonly target: ResolvedCloudflareTarget;
  readonly stateStoreExists: boolean;
  readonly dryRun: boolean;
  readonly yes: boolean;
  readonly interactive: boolean;
}) {
  if (params.stateStoreExists || params.dryRun) {
    return undefined;
  }

  const console = yield* OperatorConsole;
  const engine = yield* DeploymentEngine;
  yield* console.writeOut(
    `Cloudflare account ${params.target.accountId} does not have a Tarlane state store yet. ` +
      `Tarlane tracks its deployments in a separate Worker, "${TARLANE_STATE_STORE}", shared by every stage in the account.`,
  );
  const confirmed = yield* confirmChange({
    yes: params.yes,
    interactive: params.interactive,
    message: `Create the state store "${TARLANE_STATE_STORE}" in account ${params.target.accountId}?`,
    initial: true,
  });
  if (!confirmed) {
    return yield* new CliOperatorError({
      reason: 'cancelled',
      message: 'Deployment cancelled before creating the state store.',
    });
  }

  yield* engine.bootstrapStateStore({ target: params.target });
  return undefined;
});

/**
 * Updates an older state store after disclosing and confirming it, so its stages can be read. A dry
 * run leaves it alone and reports that it is outdated when the stage is inspected.
 */
const updateOutdatedStateStore = Effect.fnUntraced(function* (params: {
  readonly target: ResolvedCloudflareTarget;
  readonly dryRun?: boolean | undefined;
  readonly yes?: boolean | undefined;
  readonly interactive: boolean;
}) {
  const engine = yield* DeploymentEngine;
  const status = yield* engine.readStateStore({ target: params.target });
  if (status.kind !== 'outdated' || params.dryRun === true) {
    return undefined;
  }

  const console = yield* OperatorConsole;
  yield* console.writeOut(
    `The state store "${TARLANE_STATE_STORE}" in account ${params.target.accountId} has version ${status.version}; ` +
      `this CLI uses version ${EXPECTED_STATE_STORE_VERSION}. Updating it keeps the saved state of every stage, but ` +
      'CLI releases that use the older version can no longer manage any stage in this account.',
  );
  const confirmed = yield* confirmChange({
    yes: params.yes === true,
    interactive: params.interactive,
    message: `Update the state store "${TARLANE_STATE_STORE}" in account ${params.target.accountId}?`,
    initial: true,
  });
  if (!confirmed) {
    return yield* new CliOperatorError({
      reason: 'cancelled',
      message: 'Cancelled before updating the state store. Nothing was changed.',
    });
  }

  yield* engine.bootstrapStateStore({ target: params.target });
  return undefined;
});

/**
 * Inspects a stage that is about to change, after offering to update an older state store.
 */
export const inspectStageForChange = Effect.fnUntraced(function* (
  params: Parameters<typeof updateOutdatedStateStore>[0] & { readonly stage: string },
) {
  yield* updateOutdatedStateStore(params);
  const engine = yield* DeploymentEngine;
  return yield* engine.inspectStage({ target: params.target, stage: params.stage });
});
