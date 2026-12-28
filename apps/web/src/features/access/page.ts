import type { Page } from '@/ui/document.ts';
import type { Fields, Load } from '@/ui/elements.ts';

import {
  getDockerGrantCandidatesHandler,
  getRepositoryDockerGrantsHandler,
} from '@/features/access/docker/operations.server.ts';
import {
  getOrganizationPublishGrantsHandler,
  getPackagePublishGrantsHandler,
  getPublishAccessPermissionsHandler,
  getPublishGrantCandidatesHandler,
} from '@/features/access/publish/operations.server.ts';
import {
  getOrganizationWorkloadGrantsHandler,
  getPackageWorkloadGrantsHandler,
  getWorkloadGrantCandidatesHandler,
} from '@/features/access/workload/operations.server.ts';
import { fold, form, section } from '@/ui/elements.ts';
import { Effect } from 'effect';

import { role, member, people, machines, grantWorkload, dockerPeople } from './components.ts';

/**
 * Load candidates only when the actor can grant on the exact requested target.
 */
export const npmAccess = Effect.fn('Dashboard.npmAccess')(function* (data: Fields): Load<Page> {
  const [members, grants, access] = yield* Effect.all(
    [
      data.packageName
        ? getPackagePublishGrantsHandler(data)
        : getOrganizationPublishGrantsHandler(data),
      data.packageName
        ? getPackageWorkloadGrantsHandler(data)
        : getOrganizationWorkloadGrantsHandler(data),
      getPublishAccessPermissionsHandler(data),
    ],
    { concurrency: 4 },
  );
  const [users, workloads] = access.canManageGrants
    ? yield* Effect.all(
        [getPublishGrantCandidatesHandler(data), getWorkloadGrantCandidatesHandler(data)],
        { concurrency: 4 },
      )
    : [[], []];
  /**
   * Check permissions against the original grant target.
   */
  const canManage = (g: { organizationId: string | null }) =>
    g.organizationId !== null ? access.canManageOrganizationGrants : access.canManageGrants;
  return (h) =>
    h.div.children(
      section(
        h,
        'People',
        users.length > 0 &&
          fold(
            h,
            'Grant access',
            form(h, 'createPublishGrant', 'Grant role', {
              values: data,
              controls: [member(h, users), role(h)],
            }),
          ),
        people(h, members, canManage),
      ),
      section(
        h,
        'Workloads',
        grantWorkload(h, data, workloads, true),
        grantWorkload(h, data, workloads, false),
        machines(h, grants, canManage),
      ),
    );
});

/**
 * Repository reader and role editor.
 */
export const dockerAccess = Effect.fn('Dashboard.dockerAccess')(function* (
  repository: string,
  manage: boolean,
): Load<Page> {
  const data = { repository };
  const [grants, users] = yield* Effect.all(
    [
      getRepositoryDockerGrantsHandler(data),
      manage ? getDockerGrantCandidatesHandler(data) : Effect.succeed([]),
    ],
    { concurrency: 4 },
  );
  return (h) =>
    section(
      h,
      'Repository access',
      users.length > 0 &&
        fold(
          h,
          'Grant access',
          form(h, 'createDockerRepositoryGrant', 'Grant role', {
            values: { repositoryName: repository },
            controls: [member(h, users), role(h)],
          }),
        ),
      dockerPeople(h, grants),
    );
});
