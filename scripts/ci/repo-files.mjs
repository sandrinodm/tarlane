import { readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

/**
 * Absolute path to the repository root.
 */
export const repo = resolve(import.meta.dirname, '../..');

/**
 * Orders strings by code unit, so file lists do not depend on the locale.
 */
export function compareAscii(left, right) {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}

/**
 * Lists every file below `dir` as sorted POSIX relative paths.
 */
export function listFiles(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    .toSorted(compareAscii);
}
