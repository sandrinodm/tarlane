/**
 * Data shape used by npm package-name parsing. The type documents the boundary between
 * npm-compatible payloads and internal registry code.
 */
export type PackageName = {
  /**
   * Lowercase package name as npm shows it, scope included. Always equal to `normalizedName`.
   */
  name: string;

  /**
   * Name exactly as the client requested it.
   *
   * Local storage is case-insensitive, but legacy public packages such as `JSONStream` keep their
   * uppercase letters, so upstream registries must be queried with this spelling.
   */
  requestedName: string;

  /**
   * Lowercase lookup key used for case-insensitive package access.
   */
  normalizedName: string;

  /**
   * Lowercase scope of a scoped package, including the leading `@`, or null for unscoped packages.
   */
  scope: string | null;

  /**
   * Lowercase name without the scope. For an unscoped package it equals the whole name.
   */
  unscopedName: string;
};

/**
 * Safely decodes one route segment from an npm package URL.
 *
 * Npm clients may send scoped names as `%40scope%2Fpkg`; malformed escape sequences should be
 * treated as invalid names instead of throwing through the Hono request pipeline.
 */
export function decodePackageSegment(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/**
 * Matches a scoped name, splitting the scope (with its `@`) from the package segment.
 */
const SCOPED_PACKAGE_NAME_PATTERN = /^(@[^/]+)\/([^/]+)$/;

/**
 * Parses an npm package name from one or two route segments.
 *
 * Supported forms include unscoped names, encoded scoped names such as `@scope%2Fpkg`, and
 * slash-form scoped names such as `/@scope/pkg`.
 */
export function parsePackageName(firstSegment: string, secondSegment?: string): PackageName | null {
  const first = decodePackageSegment(firstSegment);
  const second = secondSegment === undefined ? undefined : decodePackageSegment(secondSegment);
  if (first === null || second === null) {
    return null;
  }

  const rawName = second === undefined ? first : `${first}/${second}`;
  const scopedMatch = SCOPED_PACKAGE_NAME_PATTERN.exec(rawName);
  if (scopedMatch !== null) {
    const [, rawScope, rawUnscopedName] = scopedMatch;
    if (rawScope === undefined || rawUnscopedName === undefined) {
      return null;
    }

    return scopedPackageName(rawScope, rawUnscopedName);
  }

  if (rawName.includes('/') || rawName.startsWith('@') || !isValidUnscopedName(rawName)) {
    return null;
  }

  const normalizedName = rawName.toLowerCase();
  return {
    name: normalizedName,
    requestedName: rawName,
    normalizedName,
    scope: null,
    unscopedName: normalizedName,
  };
}

/**
 * Builds the parsed form of a scoped name, or returns null when either part is invalid.
 *
 * The scope is stored lowercased with its `@`. The package name is stored lowercased in
 * `unscopedName`, and `requestedName` keeps the client's spelling of it.
 */
function scopedPackageName(rawScope: string, rawUnscopedName: string): PackageName | null {
  if (!isValidNamePart(rawScope.slice(1)) || !isValidScopedPackageName(rawUnscopedName)) {
    return null;
  }

  const scope = rawScope.toLowerCase();
  const unscopedName = rawUnscopedName.toLowerCase();
  const normalizedName = `${scope}/${unscopedName}`;
  return {
    name: normalizedName,
    requestedName: `${rawScope.toLowerCase()}/${rawUnscopedName}`,
    normalizedName,
    scope,
    unscopedName,
  };
}

/**
 * Matches a name part that starts with `.`, `_` or `~`, which npm does not allow there.
 */
const LEADING_PUNCTUATION_PATTERN = /^[._~]/;

/**
 * Matches a name part made only of letters, digits and `._~-`.
 */
const NAME_PART_PATTERN = /^[A-Za-z0-9._~-]+$/;

/**
 * Matches the package component of a scoped name. It may start with `_` or `-`, but not with `.` or
 * `~`.
 */
const SCOPED_PACKAGE_PART_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9._~-]*$/;

/**
 * Whether a whole unscoped name or the scope after `@` uses only letters, digits and `._~-` and
 * does not start with `.`, `_` or `~`.
 */
function isValidNamePart(value: string): boolean {
  return (
    value.length > 0 && !LEADING_PUNCTUATION_PATTERN.test(value) && NAME_PART_PATTERN.test(value)
  );
}

/**
 * Whether an unscoped package name is a valid name part and is not a name npm reserves.
 */
function isValidUnscopedName(value: string): boolean {
  return isValidNamePart(value) && !isReservedName(value);
}

/**
 * Checks the package component of a scoped name.
 *
 * Npm's validator only rejects a leading `.` or `_` on the whole name, which starts with `@` when
 * scoped, so `@scope/_pkg` is valid. A leading `.` and `~` stay rejected here to keep dot segments
 * out of storage keys.
 */
function isValidScopedPackageName(value: string): boolean {
  return value.length > 0 && SCOPED_PACKAGE_PART_PATTERN.test(value) && !isReservedName(value);
}

/**
 * Whether a package name is one npm reserves, compared case-insensitively.
 */
function isReservedName(value: string): boolean {
  const normalizedValue = value.toLowerCase();
  return normalizedValue === 'node_modules' || normalizedValue === 'favicon.ico';
}

/**
 * Longest package name npm accepts, including the scope.
 */
const MAX_PACKAGE_NAME_LENGTH = 214;

/**
 * Node.js core module names npm refuses as new unscoped package names.
 */
const CORE_MODULE_NAMES = new Set([
  'assert',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'constants',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'domain',
  'events',
  'fs',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'repl',
  'stream',
  'string_decoder',
  'sys',
  'timers',
  'tls',
  'trace_events',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'wasi',
  'worker_threads',
  'zlib',
]);

/**
 * Matches characters npm rejects in the final segment of a package name.
 */
const SPECIAL_CHARACTER_PATTERN = /[~'!()*]/;

/**
 * Checks the rules npm applies to names of newly created packages.
 *
 * Existing packages are grandfathered, so this only runs when a publish or stage would create the
 * package. Returns a human-readable reason, or null when the name is acceptable.
 */
export function newPackageNameProblem(name: string): string | null {
  if (name.length > MAX_PACKAGE_NAME_LENGTH) {
    return `package name cannot be longer than ${MAX_PACKAGE_NAME_LENGTH} characters`;
  }

  if (name !== name.toLowerCase()) {
    return 'package name cannot contain capital letters';
  }

  if (SPECIAL_CHARACTER_PATTERN.test(name.split('/').at(-1) ?? name)) {
    return 'package name cannot contain special characters ("~\'!()*")';
  }

  if (!name.startsWith('@') && CORE_MODULE_NAMES.has(name)) {
    return 'package name cannot be a Node.js core module name';
  }

  return null;
}
