import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Workloads that authorized each OIDC session.
 *
 * An install session can come from several matching workloads, so the link is a separate table.
 * Revoking a workload's sessions looks its tokens up here; rows are removed with the session or the
 * workload.
 */
export const oidcSessionWorkloads = table(
  'npm_oidc_session_workloads',
  {
    /**
     * Session token the workload contributed to.
     */
    tokenId: Schema.String,

    /**
     * Workload whose grants authorized the session.
     */
    workloadId: Schema.String,
  },
  [],
);
