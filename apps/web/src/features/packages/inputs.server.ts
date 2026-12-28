import { isValidSemverRange } from '@tarlane/npm';
import { Schema, SchemaGetter } from 'effect';

/**
 * Longest dist-tag name accepted by the dashboard and npm registry.
 */
const MAX_TAG_NAME_LENGTH = 64;

/**
 * Checks a dist-tag name the way npm does: no slashes or URL-encoded characters, no leading dot,
 * and nothing that parses as a semver range (which includes versions), since `pkg@<tag>` must stay
 * unambiguous.
 */
function isValidTagName(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_TAG_NAME_LENGTH &&
    !value.startsWith('.') &&
    encodeURIComponent(value) === value &&
    !isValidSemverRange(value)
  );
}

/**
 * Normalizes optional text inputs from package operation forms: trimmed, and blank becomes null.
 */
const OptionalText = Schema.Trim.pipe(
  Schema.decodeTo(Schema.NullOr(Schema.String), {
    decode: SchemaGetter.transform((value: string) => (value.length === 0 ? null : value)),
    encode: SchemaGetter.transform((value: string | null) => value ?? ''),
  }),
);

/**
 * Shared package name validator for package mutations.
 */
const PackageNameSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(214));

/**
 * Request schema for package visibility updates.
 */
export const VisibilitySchema = Schema.Struct({
  /**
   * Exact npm package name.
   */
  packageName: PackageNameSchema,

  /**
   * Target visibility mode.
   */
  visibility: Schema.Literals(['public', 'private']),
});

/**
 * Request schema for creating or replacing dist-tags.
 */
export const SetDistTagSchema = Schema.Struct({
  /**
   * Exact npm package name.
   */
  packageName: PackageNameSchema,

  /**
   * Dist-tag name to assign.
   */
  tag: Schema.Trim.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MAX_TAG_NAME_LENGTH),
    Schema.makeFilter((value: string) => isValidTagName(value) || 'Dist-tag name is invalid.'),
  ),

  /**
   * Target active version string.
   */
  version: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
});

/**
 * Request schema for deleting dist-tags.
 */
export const DeleteDistTagSchema = Schema.Struct({
  /**
   * Exact npm package name.
   */
  packageName: PackageNameSchema,

  /**
   * Dist-tag name to remove.
   */
  tag: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
});

/**
 * Request schema for package deprecation updates: a blank message clears the deprecation.
 */
export const DeprecateSchema = Schema.Struct({
  /**
   * Exact npm package name.
   */
  packageName: PackageNameSchema,

  /**
   * Version string to deprecate or un-deprecate.
   */
  version: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(128)),

  /**
   * Deprecation message, or blank to clear deprecation.
   */
  message: Schema.Trim.check(Schema.isMaxLength(2048)).pipe(
    Schema.decodeTo(Schema.NullOr(Schema.String), {
      decode: SchemaGetter.transform((value: string) => (value.length === 0 ? null : value)),
      encode: SchemaGetter.transform((value: string | null) => value ?? ''),
    }),
  ),
});

/**
 * Request schema for yanking package versions.
 */
export const YankSchema = Schema.Struct({
  /**
   * Exact npm package name.
   */
  packageName: PackageNameSchema,

  /**
   * Optional specific version to yank; null yanks all active versions.
   */
  version: OptionalText,

  /**
   * Operator-provided reason recorded in audit logs.
   */
  reason: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
});

/**
 * Request schema for finishing the recorded yanks of one version.
 */
export const FinishYankSchema = Schema.Struct({
  /**
   * Exact npm package name.
   */
  packageName: PackageNameSchema,

  /**
   * Version whose recorded yanks are finished. Like a yank, it has no maximum length, so every yank
   * that can start can also be finished.
   */
  version: Schema.Trim.check(Schema.isMinLength(1)),
});

/**
 * Request schema for destructive package purge operations.
 */
export const PurgeSchema = Schema.Struct({
  /**
   * Exact npm package name.
   */
  packageName: PackageNameSchema,

  /**
   * Optional specific version to purge; null purges the entire package.
   */
  version: OptionalText,

  /**
   * Operator-provided reason recorded in audit logs.
   */
  reason: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
});
