import { parseDigest } from './digests.ts';

/**
 * Longest repository name the registry accepts, in characters.
 */
const MAX_REPOSITORY_NAME_LENGTH = 255;

/**
 * Matches one `/`-separated component of a repository name: lowercase letters and digits, with
 * single `.`, `_` or `__` separators, or a run of `-` between them.
 */
const repositoryComponentPattern = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;

/**
 * Matches a tag: up to 128 characters, starting with a letter, digit or underscore, followed by
 * letters, digits, `_`, `.` or `-`.
 */
const tagPattern = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

/**
 * Parses a repository path from Docker Distribution route params.
 */
export function parseRepositoryName(value: string): string | null {
  if (value.length === 0 || value.length > MAX_REPOSITORY_NAME_LENGTH) {
    return null;
  }

  if (value !== value.toLowerCase()) {
    return null;
  }

  if (value.startsWith('/') || value.endsWith('/') || value.includes('//')) {
    return null;
  }

  if (value.includes('..')) {
    return null;
  }

  const components = value.split('/');
  if (components.some((component) => !repositoryComponentPattern.test(component))) {
    return null;
  }

  return value;
}

/**
 * Parsed tag or digest manifest reference.
 */
export type ParsedReference =
  | {
      type: 'tag';
      value: string;
    }
  | {
      type: 'digest';
      value: string;
    };

/**
 * Parses a Docker manifest reference as either a tag or canonical digest.
 */
export function parseReference(value: string): ParsedReference | null {
  const digest = parseDigest(value);
  if (digest !== null) {
    return { type: 'digest', value: digest.value };
  }

  if (value.includes(':')) {
    return null;
  }

  if (!tagPattern.test(value)) {
    return null;
  }

  return { type: 'tag', value };
}
