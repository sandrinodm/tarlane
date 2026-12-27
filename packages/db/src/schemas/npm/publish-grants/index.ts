import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Package roles a member can hold.
 *
 * Maintainers publish and manage packages; owners also manage who has access and the package
 * settings.
 */
export const packageRoles = ['maintainer', 'owner'] as const;

/**
 * Package role a member holds through a grant.
 */
export type PackageRole = (typeof packageRoles)[number];

/**
 * Package roles granted to dashboard members.
 *
 * Each row covers either one package or every package in an organization's scope. Administrators
 * act everywhere without grants; tokens owned by a member can only publish and manage packages
 * covered by a grant their owner holds at request time, so removing a grant takes effect
 * immediately.
 */
export const publishGrants = table(
  'npm_publish_grants',
  {
    /**
     * Stable grant identifier.
     */
    id: Schema.String,

    /**
     * Member receiving publish access; grants are removed with the user.
     */
    userId: Schema.String,

    /**
     * Package covered by a package grant; null for organization grants.
     */
    packageName: Schema.NullOr(Schema.String),

    /**
     * Organization whose scope is covered by an organization grant; null for package grants.
     */
    organizationId: Schema.NullOr(Schema.String),

    /**
     * Role on the covered packages: `maintainer` publishes and manages them, `owner` also manages
     * access.
     */
    role: Schema.Literals(packageRoles),

    /**
     * Administrator or owner who created the grant, kept for review after that user is removed.
     */
    grantedByUserId: Schema.NullOr(Schema.String),

    /**
     * Unix timestamp for when the grant was created.
     */
    createdAt: Schema.Int,
  },
  ['role', 'createdAt'],
);
