import type { FileSystem, Path } from 'effect';

import { Effect } from 'effect';
import { createHash } from 'node:crypto';

import { CliOperatorError } from '../errors.ts';

/**
 * Lexicographic ASCII comparator for deterministic path sorting.
 */
export function compareAscii(left: string, right: string): number {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}

/**
 * Computes the lowercase hex SHA-256 digest of a byte buffer.
 */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * FileSystem + Path bundle passed into packaged release verification helpers.
 */
export interface ReleaseFsContext {
  /**
   * Platform filesystem service.
   */
  readonly fs: FileSystem.FileSystem;

  /**
   * Platform path service.
   */
  readonly path: Path.Path;
}

/**
 * Ensures `relativePath` is a clean POSIX relative path contained strictly inside `rootDir`.
 */
export const resolveContainedPath = Effect.fnUntraced(function* (
  ctx: ReleaseFsContext,
  rootDir: string,
  relativePath: string,
  label: string,
) {
  if (
    relativePath.length === 0 ||
    relativePath.startsWith('/') ||
    relativePath.startsWith('\\') ||
    relativePath.includes('\0') ||
    relativePath.split(/[\\/]+/u).includes('..')
  ) {
    return yield* new CliOperatorError({
      reason: 'release_integrity_failed',
      message: `Unsafe ${label} path "${relativePath}" in release manifest.`,
    });
  }

  const candidate = ctx.path.resolve(rootDir, relativePath);
  const realRoot = yield* ctx.fs.realPath(rootDir).pipe(
    Effect.mapError(
      () =>
        new CliOperatorError({
          reason: 'release_integrity_failed',
          message: `Package root "${rootDir}" is inaccessible.`,
        }),
    ),
  );
  const realCandidate = yield* ctx.fs.realPath(candidate).pipe(
    Effect.mapError(
      () =>
        new CliOperatorError({
          reason: 'release_integrity_failed',
          message: `Required packaged artifact for ${label} is missing at "${relativePath}".`,
        }),
    ),
  );
  const relativeFromRoot = ctx.path.relative(realRoot, realCandidate);
  if (
    relativeFromRoot.length === 0 ||
    relativeFromRoot.startsWith('..') ||
    ctx.path.isAbsolute(relativeFromRoot)
  ) {
    return yield* new CliOperatorError({
      reason: 'release_integrity_failed',
      message: `Packaged artifact path "${relativePath}" escapes package root.`,
    });
  }

  return realCandidate;
});

/**
 * Reads a file and verifies its SHA-256 digest matches `expectedSha256`.
 */
export const verifyFileDigest = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  filePath: string,
  expectedSha256: string,
  label: string,
) {
  const bytes = yield* fs.readFile(filePath).pipe(
    Effect.mapError(
      () =>
        new CliOperatorError({
          reason: 'release_integrity_failed',
          message: `Failed to read packaged ${label} at "${filePath}".`,
        }),
    ),
  );
  const actual = sha256Hex(bytes);
  if (actual !== expectedSha256) {
    return yield* new CliOperatorError({
      reason: 'release_integrity_failed',
      message:
        `Integrity check failed for ${label}: expected SHA-256 ${expectedSha256.slice(0, 12)}, ` +
        `found ${actual.slice(0, 12)}.`,
      guidance: 'Reinstall @tarlane/cli from a trusted registry and retry.',
    });
  }

  return undefined;
});

/**
 * Recursively enumerates all regular files under `directory` as sorted POSIX relative paths.
 */
function listDirectoryFiles(
  ctx: ReleaseFsContext,
  directory: string,
  baseDir: string,
): Effect.Effect<Array<string>, CliOperatorError> {
  return Effect.gen(function* () {
    const entries = yield* ctx.fs.readDirectory(directory).pipe(
      Effect.mapError(
        () =>
          new CliOperatorError({
            reason: 'release_integrity_failed',
            message: `Failed to read packaged directory "${directory}".`,
          }),
      ),
    );

    const files: Array<string> = [];
    for (const entry of entries.toSorted(compareAscii)) {
      const full = ctx.path.join(directory, entry);
      const info = yield* ctx.fs.stat(full).pipe(
        Effect.mapError(
          () =>
            new CliOperatorError({
              reason: 'release_integrity_failed',
              message: `Failed to stat packaged file "${full}".`,
            }),
        ),
      );
      if (info.type === 'Directory') {
        const nested = yield* listDirectoryFiles(ctx, full, baseDir);
        files.push(...nested);
      } else if (info.type === 'File') {
        files.push(ctx.path.relative(baseDir, full).replaceAll('\\', '/'));
      }
    }

    return files;
  });
}

/**
 * Verifies the packaged static assets directory file count and deterministic manifest SHA-256.
 */
export const verifyAssetsDirectory = Effect.fnUntraced(function* (
  ctx: ReleaseFsContext,
  assetsDir: string,
  expectedFileCount: number,
  expectedManifestSha256: string,
) {
  const files = (yield* listDirectoryFiles(ctx, assetsDir, assetsDir)).toSorted(compareAscii);
  if (files.length !== expectedFileCount) {
    return yield* new CliOperatorError({
      reason: 'release_integrity_failed',
      message: `Dashboard static assets file count mismatch: expected ${expectedFileCount}, found ${files.length}.`,
    });
  }

  const lines = yield* Effect.forEach(
    files,
    (rel) =>
      ctx.fs.readFile(ctx.path.join(assetsDir, rel)).pipe(
        Effect.map((bytes) => `${rel}:${sha256Hex(bytes)}`),
        Effect.mapError(
          () =>
            new CliOperatorError({
              reason: 'release_integrity_failed',
              message: `Failed to read dashboard static asset "${rel}".`,
            }),
        ),
      ),
    { concurrency: 8 },
  );
  const actualManifestSha = sha256Hex(new TextEncoder().encode(lines.join('\n')));
  if (actualManifestSha !== expectedManifestSha256) {
    return yield* new CliOperatorError({
      reason: 'release_integrity_failed',
      message:
        `Dashboard static assets integrity mismatch: expected ${expectedManifestSha256.slice(0, 12)}, ` +
        `found ${actualManifestSha.slice(0, 12)}.`,
    });
  }

  return undefined;
});
