import { Effect } from 'effect';

import { CliOperatorError } from '../errors.ts';

/**
 * Parsed Semantic Versioning 2.0.0 components.
 */
export interface ParsedSemVer {
  /**
   * Major version number.
   */
  readonly major: number;

  /**
   * Minor version number.
   */
  readonly minor: number;

  /**
   * Patch version number.
   */
  readonly patch: number;

  /**
   * Ordered prerelease dot-separated identifiers (empty for stable releases).
   */
  readonly prerelease: ReadonlyArray<string>;

  /**
   * Optional build metadata (ignored when comparing precedence per SemVer 2.0.0).
   */
  readonly build: string | undefined;

  /**
   * Original version string.
   */
  readonly raw: string;
}

/**
 * SemVer 2.0.0 regular expression matching `MAJOR.MINOR.PATCH[-PRERELEASE][+BUILD]`.
 */
const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;

/**
 * Numeric prerelease identifier pattern (no leading zeros except `0`).
 */
const NUMERIC_IDENT_PATTERN = /^(0|[1-9]\d*)$/u;

/**
 * Parses a strict SemVer 2.0.0 string, returning `undefined` when invalid.
 */
export function parseSemVerOption(input: string): ParsedSemVer | undefined {
  const trimmed = input.trim();
  const match = SEMVER_PATTERN.exec(trimmed);
  if (match === null) {
    return undefined;
  }

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return undefined;
  }

  const prerelease = match[4] === undefined ? [] : match[4].split('.');
  for (const part of prerelease) {
    if (/^\d+$/u.test(part) && !NUMERIC_IDENT_PATTERN.test(part)) {
      return undefined;
    }
  }

  return {
    major,
    minor,
    patch,
    prerelease,
    build: match[5],
    raw: trimmed,
  };
}

/**
 * Parses a strict SemVer 2.0.0 string or fails with a typed `CliOperatorError`.
 */
export const parseSemVer = Effect.fn('Cli.parseSemVer')(function* (
  input: string,
  label = 'release version',
) {
  const parsed = parseSemVerOption(input);
  if (parsed === undefined) {
    return yield* new CliOperatorError({
      reason: 'state_unknown_release',
      message: `Invalid ${label} "${input}". Expected a Semantic Version such as 1.2.3.`,
    });
  }

  return parsed;
});

/**
 * Compares one pair of prerelease identifiers per SemVer 2.0.0 §11.4.
 */
function comparePrereleaseToken(a: string, b: string): -1 | 0 | 1 {
  if (a === b) {
    return 0;
  }

  const aNumeric = NUMERIC_IDENT_PATTERN.test(a);
  const bNumeric = NUMERIC_IDENT_PATTERN.test(b);
  if (aNumeric && bNumeric) {
    return Number(a) < Number(b) ? -1 : 1;
  }

  if (aNumeric !== bNumeric) {
    return aNumeric ? -1 : 1;
  }

  return a < b ? -1 : 1;
}

/**
 * Compares two prerelease identifier arrays according to SemVer 2.0.0 §11.4.
 */
function comparePrerelease(left: ReadonlyArray<string>, right: ReadonlyArray<string>): -1 | 0 | 1 {
  if (left.length === 0 || right.length === 0) {
    if (left.length === right.length) {
      return 0;
    }

    return left.length === 0 ? 1 : -1;
  }

  const count = Math.min(left.length, right.length);
  for (let index = 0; index < count; index += 1) {
    const diff = comparePrereleaseToken(left[index] ?? '', right[index] ?? '');
    if (diff !== 0) {
      return diff;
    }
  }

  if (left.length === right.length) {
    return 0;
  }

  return left.length < right.length ? -1 : 1;
}

/**
 * Compares two parsed SemVer values (`-1` if `left < right`, `0` if equal, `1` if `left > right`).
 */
export function compareParsedSemVer(left: ParsedSemVer, right: ParsedSemVer): -1 | 0 | 1 {
  if (left.major !== right.major) {
    return left.major < right.major ? -1 : 1;
  }

  if (left.minor !== right.minor) {
    return left.minor < right.minor ? -1 : 1;
  }

  if (left.patch !== right.patch) {
    return left.patch < right.patch ? -1 : 1;
  }

  return comparePrerelease(left.prerelease, right.prerelease);
}

/**
 * Compares two SemVer strings, failing with `CliOperatorError` if either is malformed.
 */
export const compareSemVer = Effect.fn('Cli.compareSemVer')(function* (
  leftRaw: string,
  rightRaw: string,
) {
  const left = yield* parseSemVer(leftRaw, 'installed release version');
  const right = yield* parseSemVer(rightRaw, 'packaged release version');
  return compareParsedSemVer(left, right);
});

/**
 * Classifies the version relationship between an installed release and the packaged CLI release.
 */
export type VersionTransition = 'same' | 'upgrade' | 'downgrade';

/**
 * Classifies moving from `installedVersion` to `packagedVersion`.
 */
export const classifyVersionTransition = Effect.fn('Cli.classifyVersionTransition')(function* (
  installedVersion: string,
  packagedVersion: string,
): Effect.fn.Return<VersionTransition, CliOperatorError> {
  const order = yield* compareSemVer(installedVersion, packagedVersion);
  if (order === 0) {
    return 'same';
  }

  return order < 0 ? 'upgrade' : 'downgrade';
});
