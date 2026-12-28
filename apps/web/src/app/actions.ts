import type { Action } from './mutations.ts';

/**
 * Match only pages that display each form. The domain services check the actor and target.
 */
const sources = [
  [/^\/npm\/registry$/u, ['updateNpmPassthroughSettings']],
  [/^\/npm\/tokens$/u, ['createToken', 'revokeToken']],
  [/^\/npm\/releases$/u, ['cleanupPublishAttempts']],
  [/^\/npm\/organizations$/u, ['createOrganization']],
  [
    /^\/npm\/organizations\/[^/]+$/u,
    ['updateOrganization', 'archiveOrganization', 'restoreOrganization'],
  ],
  [
    /^\/npm\/packages\/[^/]+$/u,
    [
      'setPackageVisibility',
      'setDistTag',
      'deleteDistTag',
      'deprecatePackageVersion',
      'yankPackageVersion',
      'finishPackageYank',
      'purgePackage',
    ],
  ],
  [
    /^\/docker\/images\/[^/]+$/u,
    ['deleteDockerTag', 'deleteDockerManifest', 'setDockerRepositoryVisibility'],
  ],
  [/^\/docker\/tokens$/u, ['createDockerCredential', 'revokeDockerCredential']],
  [/^\/users$/u, ['createUser']],
  [
    /^\/users\/[^/]+$/u,
    [
      'updateUserProfile',
      'updateUserRole',
      'deleteUser',
      'revokeUserSession',
      'unlinkUserIdentity',
      'revokeUserToken',
      'createUserToken',
    ],
  ],
  [/^\/workloads$/u, ['createWorkload']],
  [
    /^\/workloads\/[^/]+$/u,
    ['updateWorkload', 'setWorkloadEnabled', 'revokeWorkloadSessions', 'deleteWorkload'],
  ],
  [
    /^\/(?:docker\/images|users)\/[^/]+$/u,
    [
      'createDockerRepositoryGrant',
      'updateDockerRepositoryGrantRole',
      'deleteDockerRepositoryGrant',
    ],
  ],
  [
    /^\/(?:npm\/(?:packages|organizations)|users)\/[^/]+$/u,
    ['createPublishGrant', 'updatePublishGrantRole', 'deletePublishGrant'],
  ],
  [
    /^\/(?:npm\/(?:packages|organizations)|workloads)\/[^/]+$/u,
    ['createWorkloadGrant', 'updateWorkloadGrant', 'deleteWorkloadGrant'],
  ],
] satisfies Array<[RegExp, Array<Action>]>;

/**
 * An unrecognized command or URL does not dispatch a mutation.
 */
export function acceptsAction(pathname: string, action: Action) {
  return sources.some(
    ([pattern, actions]) => pattern.test(pathname) && actions.some((allowed) => allowed === action),
  );
}
