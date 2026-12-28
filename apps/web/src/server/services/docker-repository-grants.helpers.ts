import type { auditLogs, DockerRepositoryRole, Insert } from '@tarlane/db';

import { parseRepositoryName } from '@tarlane/oci';
import { Effect, Schema } from 'effect';

import type { ClientFacing } from '../runtime/errors.server.ts';
import type { AuditPayload } from './audit-logs.service.ts';

/**
 * Message shown when a member asks for a push or delete credential they are not entitled to.
 */
export const DOCKER_CREDENTIAL_ACCESS_MESSAGE =
  'You can only create push or delete credentials for repositories you have access to.';

/**
 * Message shown when a non-administrator grants access to themselves or raises their own role.
 */
export const DOCKER_SELF_GRANT_MESSAGE =
  "You can't grant access to yourself; ask another owner or an administrator.";

/**
 * Message shown when a credential repository target is not a repository, a namespace wildcard, or
 * `*`.
 */
export const DOCKER_CREDENTIAL_TARGET_MESSAGE =
  'Enter a repository such as team/api, a namespace such as team/*, ' +
  'or leave it empty for all repositories.';

/**
 * Message shown when a user holds no grant covering a repository.
 */
export const DOCKER_MAINTAINER_ACCESS_MESSAGE = 'You need maintainer access to this repository.';

/**
 * Message shown when a grant would go to a user that does not exist.
 */
export const DOCKER_GRANT_USER_NOT_FOUND_MESSAGE = 'User was not found.';

/**
 * Message shown when a grant would go to someone who is not a member.
 */
export const DOCKER_GRANT_INVALID_MEMBER_MESSAGE = 'Repository roles can only be given to members.';

/**
 * Message shown when a grant names a repository that does not exist.
 */
export const DOCKER_GRANT_REPOSITORY_NOT_FOUND_MESSAGE = 'Docker repository was not found.';

/**
 * Message shown when a grant id does not exist.
 */
export const DOCKER_GRANT_NOT_FOUND_MESSAGE = 'Grant was not found.';

/**
 * Pattern a namespace (first repository path segment) must match: one valid repository path
 * component.
 *
 * Lowercase alphanumerics separated by a single `.` or `_`, a `__`, or a run of `-`.
 */
export const DOCKER_NAMESPACE_PATTERN = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;

/**
 * Expected failure of a Docker grant check or change. `message` reaches the browser verbatim,
 * exactly as the message of the error classes it replaces.
 *
 * - `not_found`: the grant, user or repository does not exist.
 * - `conflict`: the member already holds a different role on the target.
 * - `invalid_member`: the grant would go to someone who is not a member.
 * - `access_required`: the viewer acts beyond their grants.
 */
export class DockerGrantError
  extends Schema.TaggedError<DockerGrantError>()('DockerGrantError', {
    /**
     * Machine-readable category for logs and tests.
     */
    reason: Schema.Literals(['not_found', 'conflict', 'invalid_member', 'access_required']),

    /**
     * Text shown to the user.
     */
    message: Schema.String,
  })
  implements ClientFacing
{
  /**
   * Marks the message as safe to show in the dashboard.
   */
  readonly clientFacing = true as const;
}

/**
 * The signed-in user fields grant checks need.
 */
export type DockerViewer = {
  /**
   * Dashboard user identifier.
   */
  readonly id: string;

  /**
   * Dashboard role; administrators act everywhere.
   */
  readonly role?: 'admin' | 'member' | undefined;
};

/**
 * Effective access to a repository: an administrator, a grant role, or none.
 */
export type DockerViewerRole = 'admin' | DockerRepositoryRole | null;

/**
 * Every repository and namespace grant a user holds, keyed by target.
 */
export type DockerGrantAccess = {
  /**
   * Roles from direct repository grants, keyed by repository name.
   */
  readonly repositories: ReadonlyMap<string, DockerRepositoryRole>;

  /**
   * Roles from namespace grants, keyed by lowercase namespace.
   */
  readonly namespaces: ReadonlyMap<string, DockerRepositoryRole>;
};

/**
 * A repository or a namespace a grant applies to.
 */
export type DockerGrantTarget =
  | { readonly repositoryName: string; readonly namespace?: null | undefined }
  | { readonly namespace: string; readonly repositoryName?: null | undefined };

/**
 * Options of the user-deletion audit helpers.
 */
export type DockerGrantDeletionAuditOptions = {
  /**
   * Administrator deleting the user; defaults to no actor.
   */
  readonly actor?: { readonly userId: string | null; readonly label: string };

  /**
   * Unix timestamp for the audit rows; defaults to now.
   */
  readonly now?: number;
};

/**
 * Input describing a Docker grant audit payload.
 */
export type DockerGrantAuditPayloadInput = {
  /**
   * Stable grant identifier.
   */
  readonly grantId: string;

  /**
   * Member holding the grant.
   */
  readonly member: { readonly id: string; readonly email: string };

  /**
   * Repository covered by a repository grant; null for namespace grants.
   */
  readonly repositoryName: string | null;

  /**
   * Namespace covered by a namespace grant; null for repository grants.
   */
  readonly namespace: string | null;

  /**
   * Role granted to the member.
   */
  readonly role: DockerRepositoryRole;
};

/**
 * Returns the namespace (first path segment, lowercase) of a repository name, or null without a
 * slash.
 */
export function namespaceOfDockerRepository(repositoryName: string): string | null {
  const slash = repositoryName.indexOf('/');
  return slash === -1 ? null : repositoryName.slice(0, slash).toLowerCase();
}

/**
 * Returns the stronger of two roles; owners outrank maintainers.
 */
export function strongestDockerRole(
  left: DockerRepositoryRole | null | undefined,
  right: DockerRepositoryRole | null | undefined,
): DockerRepositoryRole | null {
  if (left === 'owner' || right === 'owner') {
    return 'owner';
  }

  return left ?? right ?? null;
}

/**
 * Returns the role grants give on a repository, directly or through its namespace.
 */
export function repositoryRoleFromAccess(
  access: DockerGrantAccess,
  repositoryName: string,
): DockerRepositoryRole | null {
  const namespace = namespaceOfDockerRepository(repositoryName);
  return strongestDockerRole(
    access.repositories.get(repositoryName),
    namespace === null ? null : access.namespaces.get(namespace),
  );
}

/**
 * Returns whether a viewer may manage the grants on a target. Owners manage their repository or
 * namespace.
 */
export function canManageDockerGrantTarget(
  viewer: DockerViewer,
  access: DockerGrantAccess,
  target: DockerGrantTarget,
): boolean {
  if (viewer.role === 'admin') {
    return true;
  }

  const role =
    target.repositoryName === null || target.repositoryName === undefined
      ? access.namespaces.get(target.namespace)
      : repositoryRoleFromAccess(access, target.repositoryName);
  return role === 'owner';
}

/**
 * Matches a namespace wildcard target such as `team/*`, capturing the namespace.
 */
const NAMESPACE_WILDCARD_PATTERN = /^([^/*]+)\/\*$/;

/**
 * Returns whether a credential repository target is covered by the grants.
 *
 * Covered targets are an exact repository with a repository or namespace grant, or `ns/*` with a
 * namespace grant. `*` and anything else is never covered.
 */
export function isDockerTargetCovered(access: DockerGrantAccess, target: string): boolean {
  const wildcard = NAMESPACE_WILDCARD_PATTERN.exec(target);
  if (wildcard !== null) {
    return access.namespaces.has((wildcard[1] ?? '').toLowerCase());
  }

  return !target.includes('*') && repositoryRoleFromAccess(access, target) !== null;
}

/**
 * Normalizes a credential repository target, or returns null when it is invalid.
 *
 * Valid targets are a repository name, `namespace/*`, or `*`; input is trimmed and lowercased.
 */
export function normalizeDockerCredentialTarget(value: string): string | null {
  const target = value.trim().toLowerCase();
  if (target === '*') {
    return target;
  }

  if (target.endsWith('/*')) {
    const namespace = target.slice(0, -2);
    return DOCKER_NAMESPACE_PATTERN.test(namespace) ? target : null;
  }

  return parseRepositoryName(target);
}

/**
 * Builds the message shown when a viewer may not manage the grants of a target.
 */
export function dockerManageAccessMessage(target: DockerGrantTarget): string {
  return target.repositoryName === null || target.repositoryName === undefined
    ? 'You need to be an owner of this namespace to manage its access.'
    : 'You need to be an owner of this repository to manage its access.';
}

/**
 * Builds the message shown when a member already holds a different role on the target.
 */
export function dockerGrantConflictMessage(
  memberEmail: string,
  existingRole: DockerRepositoryRole,
): string {
  return `${memberEmail} already has ${existingRole} access; change the role instead.`;
}

/**
 * Orders roles so that a raise is a higher rank: owner above maintainer, and no role below both.
 */
function roleRank(role: DockerRepositoryRole | null): number {
  if (role === 'owner') {
    return 2;
  }

  return role === 'maintainer' ? 1 : 0;
}

/**
 * Fails unless a non-administrator is changing a grant of someone else or lowering their own role.
 *
 * Creating a grant for yourself and raising your own role are refused; demoting or removing
 * yourself is fine.
 */
export const requireNotSelfGrant = (
  actor: DockerViewer,
  memberUserId: string,
  change: { readonly from: DockerRepositoryRole | null; readonly to: DockerRepositoryRole | null },
): Effect.Effect<void, DockerGrantError> => {
  if (actor.role === 'admin' || actor.id !== memberUserId) {
    return Effect.void;
  }

  return roleRank(change.to) > roleRank(change.from)
    ? Effect.fail(
        new DockerGrantError({ reason: 'access_required', message: DOCKER_SELF_GRANT_MESSAGE }),
      )
    : Effect.void;
};

/**
 * Builds the audit target fields for a grant on a repository or namespace.
 */
function dockerGrantAuditTarget(repositoryName: string | null, namespace: string | null) {
  if (repositoryName !== null) {
    return {
      targetType: 'docker_repository',
      targetId: repositoryName,
      artifactKind: 'docker_image',
      artifactName: repositoryName,
    };
  }

  return {
    targetType: 'docker_namespace',
    targetId: namespace,
    artifactKind: 'docker_image',
    artifactName: `${namespace}/*`,
  };
}

/**
 * Builds the audit payload naming the member, target, and role of a grant.
 */
export function dockerGrantAuditPayload(input: DockerGrantAuditPayloadInput) {
  return {
    grantId: input.grantId,
    memberUserId: input.member.id,
    memberEmail: input.member.email,
    repositoryName: input.repositoryName,
    namespace: input.namespace,
    role: input.role,
  };
}

/**
 * Builds an audit log row for a Docker grant change, ready for `db.insert(auditLogs).values(...)`.
 */
export function buildDockerGrantAuditRow(input: {
  readonly id: string;
  readonly eventType: string;
  readonly actor: { readonly userId: string | null; readonly label: string };
  readonly repositoryName: string | null;
  readonly namespace: string | null;
  readonly payload: AuditPayload;
  readonly now: number;
}): Insert<typeof auditLogs> {
  const target = dockerGrantAuditTarget(input.repositoryName, input.namespace);
  return {
    id: input.id,
    eventType: input.eventType,
    actorType: 'user',
    actorUserId: input.actor.userId,
    actorTokenId: null,
    actorLabel: input.actor.label,
    targetType: target.targetType,
    targetId: target.targetId,
    artifactKind: target.artifactKind,
    artifactName: target.artifactName,
    artifactReference: null,
    ipAddress: null,
    userAgent: null,
    payloadJson: JSON.stringify(input.payload),
    createdAt: input.now,
  };
}
