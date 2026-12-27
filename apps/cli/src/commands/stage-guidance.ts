import type { DeploymentRecord } from '../schemas.ts';
import type { StageInspectionResult } from '../services/engine.ts';

/**
 * README section describing how to finish or replace a first install that failed part-way.
 */
const FAILED_INSTALL_SECTION = '"Recover a failed first install" in the @tarlane/cli README';

/**
 * README section describing how to compare D1, release and state migration histories by hand.
 */
const RECONCILE_SECTION = '"Reconcile D1 migration history" in the @tarlane/cli README';

/**
 * Next step when live D1 migrations differ from the stage record and nothing proves where the
 * difference came from.
 */
export const UNVERIFIED_DRIFT_GUIDANCE =
  'The difference could not be verified as an interrupted run of this release, so nothing was ' +
  `changed. Follow ${RECONCILE_SECTION}; never edit __alchemy_migrations to make the histories match.`;

/**
 * Next step when a command that never recovers migrations finds D1 out of step with the record.
 */
export function migrationDriftGuidance(stage: string): string {
  return (
    'Refusing to mutate against drifted D1 migration history. If an upgrade of this stage was ' +
    `interrupted, re-run \`tarlane upgrade --stage ${stage}\` or \`tarlane deploy --stage ${stage} --resume\` ` +
    'with the same @tarlane/cli release; it continues only after verifying the applied ' +
    `migrations. Otherwise follow ${RECONCILE_SECTION}.`
  );
}

/**
 * Returns the deployment record of an installed or interrupted stage, if this release can read one.
 */
export function readableRecord(inspected: StageInspectionResult): DeploymentRecord | undefined {
  if (inspected.kind === 'installed') {
    return inspected.record;
  }

  return inspected.kind === 'incomplete' ? inspected.partialRecord : undefined;
}

/**
 * Next step for an incomplete stage. `deploy --resume` and `upgrade` need a readable deployment
 * record, so they are only suggested when one exists.
 */
export function incompleteStageGuidance(
  stage: string,
  inspected: Extract<StageInspectionResult, { readonly kind: 'incomplete' }>,
): string {
  if (inspected.partialRecord !== undefined) {
    return (
      `Re-run \`tarlane deploy --stage ${stage} --resume\` or \`tarlane upgrade --stage ${stage}\` ` +
      'with the @tarlane/cli release that was interrupted.'
    );
  }

  if (inspected.unreadableRecord === true) {
    return (
      'This release cannot read the saved deployment record. Use the @tarlane/cli version that ' +
      'last managed the stage.'
    );
  }

  return (
    'This stage has resources but no deployment record, usually because its first install stopped ' +
    'early. `--resume` and `upgrade` cannot continue it. Remove it with ' +
    `\`tarlane destroy --stage ${stage}\` and deploy again, or install to an unused stage name with ` +
    `\`tarlane deploy --stage <new-stage>\`. See ${FAILED_INSTALL_SECTION}.`
  );
}
