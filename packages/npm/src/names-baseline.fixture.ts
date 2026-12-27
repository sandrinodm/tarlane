/**
 * Data shape used by npm package-name parsing. The type documents the boundary between
 * npm-compatible payloads and internal registry code.
 */
export type PackageName = {
  /**
   * Human-readable or npm-visible name carried by this registry shape. This field is part of npm
   * package-name parsing.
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
   * Lowercase lookup key used for case-insensitive package access. This field is part of npm
   * package-name parsing.
   */
  normalizedName: string;

  /**
   * Npm scope portion of a scoped package name, or null for unscoped packages. This field is part
   * of npm package-name parsing.
   */
  scope: string | null;

  /**
   * Unscoped Name field for npm package-name parsing. The comment records how this value
   * participates in the registry contract.
   */
  unscopedName: string;
};

/**
 * Safely decodes one route segment from an npm package URL.
 *
 * Npm clients may send scoped names as `%40scope%2Fpkg`; malformed escape sequences should be
 * treated as invalid names instead of throwing through the Hono request pipeline.
 */
function decodePackageSegment(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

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
  const scopedMatch = /^(@[^/]+)\/([^/]+)$/.exec(rawName);
  if (scopedMatch !== null) {
    const [, rawScope, rawUnscopedName] = scopedMatch;
    if (rawScope === undefined || rawUnscopedName === undefined) {
      return null;
    }

    if (!isValidNamePart(rawScope.slice(1)) || !isValidUnscopedName(rawUnscopedName)) {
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
 * Checks Valid Name Part for npm package-name parsing. The predicate keeps compatibility edge cases
 * explicit at the call site.
 */
function isValidNamePart(value: string): boolean {
  return value.length > 0 && !/^[._~]/.test(value) && /^[A-Za-z0-9._~-]+$/.test(value);
}

/**
 * Checks Valid Unscoped Name for npm package-name parsing. The predicate keeps compatibility edge
 * cases explicit at the call site.
 */
function isValidUnscopedName(value: string): boolean {
  const normalizedValue = value.toLowerCase();
  return (
    isValidNamePart(value) &&
    normalizedValue !== 'node_modules' &&
    normalizedValue !== 'favicon.ico'
  );
}
