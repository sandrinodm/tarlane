import type { auditLogs, Insert, PackageRole, UserRole } from '@tarlane/db';
import type { DatabaseClient } from '@tarlane/db/d1';

import { Schema } from 'effect';

import type { ClientFacing } from '../runtime/errors.server.ts';
import type { AuditPayload } from './audit-logs.service.ts';

/**
 * Message shown when a member asks for a publish token they are not entitled to.
 */
export const PUBLISH_ACCESS_REQUIRED_MESSAGE =
  'You can only create publish tokens for packages you have publish access to.';

/**
 * Message shown when a non-administrator tries to grant access to themselves.
 */
export const PUBLISH_GRANT_SELF_GRANT_MESSAGE =
  "You can't grant access to yourself; ask another owner or an administrator.";

/**
 * Message shown when a grant targets an archived organization.
 */
export const PUBLISH_GRANT_ARCHIVED_MESSAGE =
  "Archived organizations can't receive new access grants.";

/**
 * Message shown when an action needs a package role the user does not hold.
 */
export function packageRoleRequiredMessage(required: PackageRole): string {
  return required === 'owner'
    ? 'This action requires an administrator or an owner of this package.'
    : 'This action requires an administrator or a maintainer of this package.';
}

/**
 * Message shown when a user may not manage access to a package or organization.
 */
export function publishGrantPermissionMessage(target: 'package' | 'organization'): string {
  return target === 'package'
    ? 'Only administrators and owners of this package can manage its access.'
    : 'Only administrators and owners of this organization can manage its access.';
}

/**
 * Message shown when a member already holds a grant with a different role.
 */
export function publishGrantConflictMessage(member: string, role: PackageRole): string {
  return `${member} already has ${role} access; change the role instead.`;
}

/**
 * Expected failure of a publish grant check or change.
 *
 * `message` reaches the browser verbatim, exactly as the message of the per-case error classes it
 * replaces did.
 */
export class PublishGrantError
  extends Schema.TaggedError<PublishGrantError>()('PublishGrantError', {
    /**
     * Which kind of refusal this is.
     */
    reason: Schema.Literals([
      'not_found',
      'permission',
      'recipient',
      'self_grant',
      'conflict',
      'archived',
      'publish_access_required',
      'package_role_required',
    ]),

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
 * Returns the npm scope (`@scope`) of a package name, or null for unscoped packages.
 */
export function scopeOfPackageName(packageName: string): string | null {
  if (!packageName.startsWith('@')) {
    return null;
  }

  const slash = packageName.indexOf('/');
  return slash === -1 ? null : packageName.slice(0, slash).toLowerCase();
}

/**
 * Role a user holds on a package: `admin` for administrators, a grant role, or null without access.
 */
export type PackageAccessRole = 'admin' | PackageRole | null;

/**
 * Minimal user shape the role checks need.
 */
export type RoleSubject = {
  /**
   * Dashboard user identifier.
   */
  readonly id: string;

  /**
   * Dashboard role of the user.
   */
  readonly role?: UserRole | undefined;
};

/**
 * Picks the strongest role from a list of grant roles.
 */
export function strongestRole(roles: ReadonlyArray<PackageRole>): PackageRole | null {
  if (roles.includes('owner')) {
    return 'owner';
  }

  return roles.includes('maintainer') ? 'maintainer' : null;
}

/**
 * Package or organization whose access list is being changed.
 */
export type NpmGrantTarget = {
  /**
   * Package covered by a direct package grant; null for organization grants.
   */
  readonly packageName: string | null;

  /**
   * Npm scope of the covered organization; null for package grants or unknown organizations.
   */
  readonly organizationScope: string | null;
};

/**
 * Target a member asks to publish to.
 */
export type PublishTarget = {
  /**
   * What the publish token covers.
   */
  readonly scopeType: 'all' | 'organization' | 'package';

  /**
   * Package name or npm scope the token covers; null for `all`.
   */
  readonly scopeTarget: string | null;
};

/**
 * Grant row with the details its audit events name.
 */
export type GrantAuditRow = {
  /**
   * Stable grant identifier.
   */
  id: string;

  /**
   * Member holding the grant.
   */
  userId: string;

  /**
   * Email address of the member.
   */
  userEmail: string;

  /**
   * Package covered by a direct package grant; null for organization grants.
   */
  packageName: string | null;

  /**
   * Organization covered by an organization grant; null for package grants.
   */
  organizationId: string | null;

  /**
   * Npm scope of the covered organization; null for package grants.
   */
  organizationScope: string | null;

  /**
   * Role the member holds on the covered packages.
   */
  role: PackageRole;
};

/**
 * Builds the failure for a member asking for publish access beyond their grants.
 */
export function publishAccessRequired(): PublishGrantError {
  return new PublishGrantError({
    reason: 'publish_access_required',
    message: PUBLISH_ACCESS_REQUIRED_MESSAGE,
  });
}

/**
 * Effect SQL database surface used to read and audit grants about to disappear.
 */
type GrantAuditDb = DatabaseClient;

/**
 * Builds the audit target fields for a grant on a package or organization.
 */
export function grantAuditTarget(packageName: string | null, organizationId: string | null) {
  if (packageName !== null) {
    return {
      targetType: 'artifact',
      targetId: packageName,
      artifactKind: 'npm_package',
      artifactName: packageName,
    };
  }

  return { targetType: 'organization', targetId: organizationId };
}

/**
 * Fields describing a publish grant audit payload.
 */
type GrantAuditPayloadInput = {
  /**
   * Stable grant identifier.
   */
  readonly grantId: string;

  /**
   * Member holding the grant.
   */
  readonly member: { readonly id: string; readonly email: string };

  /**
   * Package covered by a direct package grant; null for organization grants.
   */
  readonly packageName: string | null;

  /**
   * Organization covered by an organization grant; null for package grants.
   */
  readonly organizationId: string | null;

  /**
   * Npm scope of the covered organization; null for package grants.
   */
  readonly organizationScope: string | null;

  /**
   * Role the member holds on the covered packages.
   */
  readonly role: PackageRole;
};

/**
 * Builds the audit payload naming the member and target of a grant.
 */
function grantAuditPayload(input: GrantAuditPayloadInput) {
  return {
    grantId: input.grantId,
    memberUserId: input.member.id,
    memberEmail: input.member.email,
    packageName: input.packageName,
    organizationId: input.organizationId,
    organizationScope: input.organizationScope,
    role: input.role,
  };
}

/**
 * Builds one grant audit insert for a batch.
 */
export function grantAuditStatement(db: GrantAuditDb, input: GrantAuditInput) {
  return db`INSERT INTO "audit_logs" ${db.insert(buildGrantAuditRow(input))}`;
}

/**
 * Input describing one grant audit event.
 */
export type GrantAuditInput = {
  /**
   * Audit row id, drawn from the `Ids` service by the caller.
   */
  readonly id: string;

  /**
   * Machine-readable audit event name.
   */
  readonly eventType: string;

  /**
   * Administrator performing the change.
   */
  readonly actor: { readonly userId: string; readonly label: string };

  /**
   * Grant the event describes.
   */
  readonly grant: GrantAuditRow;

  /**
   * Extra payload fields merged into the event payload.
   */
  readonly extraPayload?: AuditPayload;

  /**
   * Unix timestamp of the event.
   */
  readonly now: number;
};

/**
 * Builds the audit row for one grant event.
 *
 * The caller passes the `id`, drawn from the `Ids` service, so the row is deterministic under test.
 */
export function buildGrantAuditRow(input: GrantAuditInput): Insert<typeof auditLogs> {
  const { grant } = input;
  return {
    id: input.id,
    eventType: input.eventType,
    actorType: 'user',
    actorUserId: input.actor.userId,
    actorTokenId: null,
    actorLabel: input.actor.label,
    ...grantAuditTarget(grant.packageName, grant.organizationId),
    artifactReference: null,
    ipAddress: null,
    userAgent: null,
    payloadJson: JSON.stringify({
      ...grantAuditPayload({
        grantId: grant.id,
        member: { id: grant.userId, email: grant.userEmail },
        packageName: grant.packageName,
        organizationId: grant.organizationId,
        organizationScope: grant.organizationScope,
        role: grant.role,
      }),
      ...input.extraPayload,
    }),
    createdAt: input.now,
  };
}
