import semver from 'semver';

/**
 * Longest version or range accepted. Node-semver has the same limit for versions, but none for
 * ranges.
 */
const MAX_SEMVER_LENGTH = 256;

/**
 * Validates the exact SemVer shape npm accepts for package versions.
 *
 * This deliberately rejects loose forms such as leading zero numeric identifiers, empty
 * prerelease/build identifiers, and a leading "v". The anchored pattern enforces strictness, and
 * node-semver additionally enforces its numeric range and length limits.
 */
export function isValidSemverVersion(value: string): boolean {
  return (
    value.length <= MAX_SEMVER_LENGTH &&
    SEMVER_VERSION_PATTERN.test(value) &&
    semver.valid(value) !== null
  );
}

/**
 * Numeric identifier fragment that rejects leading zeroes.
 */
const NUMERIC_IDENTIFIER = String.raw`0|[1-9]\d*`;

/**
 * Non-numeric identifier fragment accepted in prerelease identifiers.
 *
 * Matches node-semver: any identifier containing a letter or hyphen is alphanumeric, so
 * digit-leading forms such as `0a` or `20261026abc` are valid.
 */
const NON_NUMERIC_IDENTIFIER = String.raw`\d*[A-Za-z-][0-9A-Za-z-]*`;

/**
 * Prerelease identifier fragment built from SemVer numeric and text rules.
 */
const PRERELEASE_IDENTIFIER = `(?:${NUMERIC_IDENTIFIER}|${NON_NUMERIC_IDENTIFIER})`;

/**
 * Build metadata identifier fragment accepted after the plus suffix.
 */
const BUILD_IDENTIFIER = '[0-9A-Za-z-]+';

/**
 * Strict SemVer pattern used by npm package version validation.
 */
const SEMVER_VERSION_PATTERN = new RegExp(
  `^(?:${NUMERIC_IDENTIFIER})\\.(?:${NUMERIC_IDENTIFIER})\\.(?:${NUMERIC_IDENTIFIER})` +
    `(?:-${PRERELEASE_IDENTIFIER}(?:\\.${PRERELEASE_IDENTIFIER})*)?` +
    `(?:\\+${BUILD_IDENTIFIER}(?:\\.${BUILD_IDENTIFIER})*)?$`,
);

/**
 * Resolves a semver range against published versions, as npmjs does for `GET /{package}/{range}`.
 *
 * Returns the highest satisfying version, or null when the input is too long, is not a valid range,
 * or matches nothing. Prereleases only match ranges that name a prerelease on the same tuple,
 * following node-semver.
 */
export function maxSatisfyingVersion(
  versions: ReadonlyArray<string>,
  range: string,
): string | null {
  return range.length > MAX_SEMVER_LENGTH ? null : semver.maxSatisfying([...versions], range);
}

/**
 * Whether a package.json version is the one being published. Npm drops a leading `v` or `=`,
 * surrounding whitespace and build metadata from the version before it publishes.
 */
export function isPublishedAs(declared: string, published: string): boolean {
  const cleaned = declared.length > MAX_SEMVER_LENGTH ? null : semver.clean(declared, true);
  return cleaned !== null && cleaned === semver.clean(published, true);
}

/**
 * Whether a string parses as a semver range, which npm forbids as a dist-tag. Callers limit the
 * length first.
 */
export function isValidSemverRange(value: string): boolean {
  return semver.validRange(value) !== null;
}

/**
 * Compares two versions with semver precedence.
 */
export function compareSemverVersions(left: string, right: string): number {
  return semver.compare(left, right);
}
