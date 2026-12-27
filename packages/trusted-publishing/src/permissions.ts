import { Option, Schema } from 'effect';

import { decodeStrictOption } from './schema.ts';

/**
 * Npm trusted publisher permissions.
 *
 * - `createPackage`: publish directly with `npm publish`.
 * - `createStagedPackage`: stage with `npm stage publish` for human approval.
 * - `manageDistTags`: add and remove dist-tags with `npm dist-tag`.
 */
export const TrustedPublisherPermissionSchema = Schema.Literals([
  'createPackage',
  'createStagedPackage',
  'manageDistTags',
]).annotate({ message: 'must be createPackage, createStagedPackage, or manageDistTags' });

/**
 * A trusted publisher permission.
 */
export type TrustedPublisherPermission = typeof TrustedPublisherPermissionSchema.Type;

/**
 * Message for a permissions value that is not a list. Used by both the required and the optional
 * permission schemas so the wording stays identical.
 */
const PERMISSION_LIST_MESSAGE = 'must be a list of permissions';

/**
 * Permission list accepted on trusted publisher configurations.
 */
export const TrustedPublisherPermissionsSchema = Schema.Array(TrustedPublisherPermissionSchema)
  .annotate({ message: PERMISSION_LIST_MESSAGE })
  .check(Schema.isMinLength(1, { message: 'must list at least one permission' }));

/**
 * Optional `permissions` field of a trusted publisher configuration.
 */
export const OptionalTrustedPublisherPermissionsSchema = Schema.optional(
  TrustedPublisherPermissionsSchema,
).annotate({
  message: PERMISSION_LIST_MESSAGE,
});

/**
 * Decoder for {@link TrustedPublisherPermissionsSchema}.
 */
const decodePermissions = decodeStrictOption(TrustedPublisherPermissionsSchema);

/**
 * Permissions given to configurations created without an explicit list, matching what trusted
 * publishing allowed before permissions existed.
 */
export const DEFAULT_TRUSTED_PUBLISHER_PERMISSIONS: ReadonlyArray<TrustedPublisherPermission> = [
  'createPackage',
  'createStagedPackage',
];

/**
 * Normalizes a permission list: known values only, deduplicated, in npm's documented order. Returns
 * the defaults when the input is missing.
 */
export function normalizeTrustedPublisherPermissions(
  value: unknown,
): Array<TrustedPublisherPermission> {
  if (value === undefined || value === null) {
    return [...DEFAULT_TRUSTED_PUBLISHER_PERMISSIONS];
  }

  const parsed = decodePermissions(value);
  if (Option.isNone(parsed)) {
    return [];
  }

  return TrustedPublisherPermissionSchema.literals.filter((permission) =>
    parsed.value.includes(permission),
  );
}
