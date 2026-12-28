import type { DockerRepositoryGrant } from '@/features/access/docker/model.ts';
import type { PublishGrant } from '@/features/access/publish/model.ts';
import type { WorkloadCandidate } from '@/features/access/workload/model.ts';
import type { WorkloadGrant } from '@/server/services/workloads.service.ts';
import type { H } from '@/ui/document.ts';
import type { Fields } from '@/ui/elements.ts';

import { providerOption } from '@/features/workloads/format.ts';
import { date, field, fold, form, link, path, pick, rows, toggle } from '@/ui/elements.ts';
import { DEFAULT_PUBLISH_GRANT_ACTIONS } from '@tarlane/trusted-publishing';

/**
 * Owners can assign roles within their target. Inherited grants keep their original target.
 */
export function role(h: H, value = 'maintainer') {
  return pick(h, 'role', 'Role', {
    choices: [
      ['maintainer', 'Maintainer'],
      ['owner', 'Owner'],
    ],
    value,
  });
}

/**
 * The recipient of a grant is always a deliberate choice, so nobody is selected in advance.
 */
export function member(h: H, candidates: ReadonlyArray<{ id: string; email: string }>) {
  return pick(h, 'userId', 'Member', {
    choices: candidates.map((u) => [u.id, u.email]),
    placeholder: 'Select member',
  });
}

/**
 * Show the target and member so grants inherited from a parent stay distinguishable.
 */
export function people(
  h: H,
  grants: Array<PublishGrant>,
  canManage: (grant: PublishGrant) => boolean,
) {
  return rows(h, 'members', ['Member', 'Scope', 'Role', 'Granted', 'Actions'], {
    body: grants.map((g) => [
      link(h, path('/users', g.userId), g.userEmail),
      g.packageName ?? g.organizationScope,
      g.role,
      date(h, g.createdAt),
      canManage(g) &&
        fold(
          h,
          'Manage',
          form(h, 'updatePublishGrantRole', 'Save role', {
            values: { grantId: g.id },
            controls: [role(h, g.role)],
          }),
          form(h, 'deletePublishGrant', 'Remove grant', {
            values: { grantId: g.id },
            controls: [],
            danger: true,
          }),
        ),
    ]),
  });
}

/**
 * Read-only grants never send write flags. Publish grants can be restricted per operation.
 */
export function permissions(h: H, supportsPublish: boolean, current?: WorkloadGrant) {
  if (!supportsPublish) {
    return [
      h.input.attrs({ type: 'hidden', name: 'permission', value: 'read' }),
      h.p.class('muted').children('Read only · Vercel deployments can install packages.'),
    ];
  }

  const actions =
    current?.permission === 'publish' ? current.actions : DEFAULT_PUBLISH_GRANT_ACTIONS;
  return [
    pick(h, 'permission', 'Permission', {
      choices: [
        ['read', 'Read'],
        ['publish', 'Publish'],
      ],
      value: current?.permission,
    }),
    h.fieldset.class('publish-actions').children(
      h.legend.children('Allow these operations'),
      toggle(h, 'allowPublish', 'Publish', { checked: actions.allowPublish }),
      toggle(h, 'allowStage', 'Stage', { checked: actions.allowStage }),
      toggle(h, 'allowDistTag', 'Manage distribution tags', {
        checked: actions.allowDistTag,
      }),
    ),
  ];
}

/**
 * Workload grants shared between resource and workload detail pages.
 */
export function machines(
  h: H,
  grants: Array<WorkloadGrant>,
  canManage: (grant: WorkloadGrant) => boolean,
) {
  return rows(h, 'workload grants', ['Workload', 'Scope', 'Permission', 'Granted by', 'Actions'], {
    body: grants.map((g) => [
      link(h, path('/workloads', g.workloadId), g.workloadName),
      g.packageName ??
        h.div.children(
          g.organizationScope,
          h.small.children(g.organizationArchived ? 'Archived' : 'Entire scope'),
        ),
      g.permission === 'read'
        ? 'read'
        : [
            g.actions.allowPublish && 'publish',
            g.actions.allowStage && 'stage',
            g.actions.allowDistTag && 'dist-tags',
          ]
            .filter(Boolean)
            .join(', '),
      g.grantedByLabel,
      canManage(g) &&
        fold(
          h,
          'Manage',
          h.small.children(
            g.organizationId
              ? 'Changes affect all packages in this scope and revoke active workload sessions.'
              : 'Changes revoke active workload sessions.',
          ),
          providerOption(g.workloadProvider).supportsPublish &&
            form(h, 'updateWorkloadGrant', 'Save permissions', {
              values: { grantId: g.id },
              controls: permissions(h, true, g),
            }),
          form(h, 'deleteWorkloadGrant', 'Remove grant', {
            values: { grantId: g.id },
            controls: [],
            danger: true,
          }),
        ),
    ]),
  });
}

/**
 * Keep read-only providers separate even when scripts cannot run.
 */
export function grantWorkload(
  h: H,
  data: Fields,
  workloads: Array<WorkloadCandidate>,
  publish: boolean,
) {
  const available = workloads.filter((w) => w.supportsPublish === publish);
  return (
    available.length > 0 &&
    fold(
      h,
      publish ? 'Grant CI access' : 'Grant Vercel access',
      form(h, 'createWorkloadGrant', 'Grant permission', {
        values: data,
        controls: [
          pick(h, 'workloadId', 'Workload', {
            choices: available.map((w) => [
              w.id,
              w.name + ' · ' + w.identityLabel + ' · ' + providerOption(w.provider).label,
            ]),
          }),
          ...permissions(h, publish),
        ],
      }),
    )
  );
}

/**
 * Docker-specific roles are independent of npm organization membership.
 */
export function dockerPeople(h: H, grants: Array<DockerRepositoryGrant>) {
  return rows(h, 'Docker grants', ['Member', 'Scope', 'Role', 'Actions'], {
    body: grants.map((g) => [
      link(h, path('/users', g.userId), g.userEmail),
      g.repositoryName ?? g.namespace + '/*',
      g.role,
      g.canManage &&
        fold(
          h,
          'Manage',
          form(h, 'updateDockerRepositoryGrantRole', 'Save role', {
            values: { grantId: g.id },
            controls: [role(h, g.role)],
          }),
          form(h, 'deleteDockerRepositoryGrant', 'Remove grant', {
            values: { grantId: g.id },
            controls: [],
            danger: true,
          }),
        ),
    ]),
  });
}

/**
 * Assign exact or namespace-wide access from a user's profile. Access to a whole npm scope is
 * granted on the page of its organization.
 */
export function grantUser(h: H, userId: string) {
  return h.div.children(
    fold(
      h,
      'Grant Docker access',
      form(h, 'createDockerRepositoryGrant', 'Grant repository', {
        values: { userId },
        controls: [field(h, 'repositoryName', 'Repository'), role(h)],
      }),
      form(h, 'createDockerRepositoryGrant', 'Grant namespace', {
        values: { userId },
        controls: [field(h, 'namespace', 'Namespace'), role(h)],
      }),
    ),
    fold(
      h,
      'Grant npm access',
      form(h, 'createPublishGrant', 'Grant package', {
        values: { userId },
        controls: [field(h, 'packageName', 'Package'), role(h)],
      }),
      h.p.children(
        'To grant a whole scope, open its organization and use Grant access. ',
        link(h, '/npm/organizations', 'Choose an organization →'),
      ),
    ),
  );
}
