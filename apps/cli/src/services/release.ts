import { Context, Effect, FileSystem, Layer, Path, Schema } from 'effect';

import type { ReleaseManifest } from '../schemas.ts';
import type { TarlanePackagedTarget } from '../stack/stack.ts';
import type { ReleaseFsContext } from './release-verify.ts';

import { CliOperatorError } from '../errors.ts';
import { decodeJsonWithSchema } from '../json.ts';
import { ReleaseManifestSchema } from '../schemas.ts';
import {
  compareAscii,
  resolveContainedPath,
  verifyAssetsDirectory,
  verifyFileDigest,
} from './release-verify.ts';

export { sha256Hex } from './release-verify.ts';

/**
 * Verified packaged release ready to drive `createTarlaneStack`.
 */
export interface LoadedRelease {
  /**
   * Resolved absolute root directory of the installed `@tarlane/cli` package.
   */
  readonly packageRoot: string;

  /**
   * Schema-validated release manifest.
   */
  readonly manifest: ReleaseManifest;

  /**
   * Absolute artifact paths and verified migration metadata for the shared stack factory.
   */
  readonly target: TarlanePackagedTarget;
}

/**
 * Shape of the `ReleaseLoader` service.
 */
export interface ReleaseLoaderShape {
  /**
   * Reads the packaged CLI version without loading Cloudflare state or credentials.
   */
  readonly readPackageVersion: Effect.Effect<string, CliOperatorError>;

  /**
   * Loads, validates, and integrity-verifies the packaged release manifest and every artifact.
   */
  readonly loadRelease: Effect.Effect<LoadedRelease, CliOperatorError>;
}

/**
 * Schema for reading the version field from `package.json`.
 */
const PackageVersionSchema = Schema.Struct({
  /**
   * Package version string.
   */
  version: Schema.String,
});

/**
 * Resolves the installed package root directory from `import.meta.url` without consulting cwd.
 */
const discoverPackageRoot = Effect.fnUntraced(function* (
  ctx: ReleaseFsContext,
  explicitRoot?: string,
) {
  if (explicitRoot !== undefined) {
    return ctx.path.resolve(explicitRoot);
  }

  const moduleDir = import.meta.dirname;
  const candidates = [
    ctx.path.resolve(moduleDir, '..'),
    ctx.path.resolve(moduleDir, '../..'),
    ctx.path.resolve(moduleDir, '../../..'),
  ];
  for (const candidate of candidates) {
    const hasManifest = yield* ctx.fs
      .exists(ctx.path.join(candidate, 'release-manifest.json'))
      .pipe(Effect.orElseSucceed(() => false));
    if (hasManifest) {
      return candidate;
    }
  }

  for (const candidate of candidates) {
    const hasPkg = yield* ctx.fs
      .exists(ctx.path.join(candidate, 'package.json'))
      .pipe(Effect.orElseSucceed(() => false));
    if (hasPkg) {
      return candidate;
    }
  }

  return ctx.path.resolve(moduleDir, '..');
});

/**
 * Reads the package version from `release-manifest.json` or falls back to `package.json`.
 */
const readVersionFromRoot = Effect.fnUntraced(function* (ctx: ReleaseFsContext, root: string) {
  const manifestPath = ctx.path.join(root, 'release-manifest.json');
  const hasManifest = yield* ctx.fs.exists(manifestPath).pipe(Effect.orElseSucceed(() => false));
  if (hasManifest) {
    const raw = yield* ctx.fs.readFileString(manifestPath).pipe(
      Effect.mapError(
        () =>
          new CliOperatorError({
            reason: 'release_integrity_failed',
            message: `Failed to read release-manifest.json in "${root}".`,
          }),
      ),
    );
    const decoded = yield* decodeJsonWithSchema({
      schema: ReleaseManifestSchema,
      raw,
      reason: 'release_integrity_failed',
      errorMessage: 'Invalid or unsupported release-manifest.json schema.',
    });
    return decoded.releaseVersion;
  }

  const pkgRaw = yield* ctx.fs.readFileString(ctx.path.join(root, 'package.json')).pipe(
    Effect.mapError(
      () =>
        new CliOperatorError({
          reason: 'release_integrity_failed',
          message: `Could not read package.json in "${root}".`,
        }),
    ),
  );
  const pkg = yield* decodeJsonWithSchema({
    schema: PackageVersionSchema,
    raw: pkgRaw,
    reason: 'release_integrity_failed',
    errorMessage: 'Missing or malformed version in package.json.',
  });
  return pkg.version;
});

/**
 * Verifies every packaged SQL migration matches the ordered digest list in `manifest`.
 */
const verifyPackagedMigrations = Effect.fnUntraced(function* (
  ctx: ReleaseFsContext,
  root: string,
  migrationsDir: string,
  manifest: ReleaseManifest,
) {
  const diskMigrations = (yield* ctx.fs.readDirectory(migrationsDir).pipe(
    Effect.mapError(
      () =>
        new CliOperatorError({
          reason: 'release_integrity_failed',
          message: `Could not read packaged migrations directory "${migrationsDir}".`,
        }),
    ),
  ))
    .filter((name) => name.endsWith('.sql'))
    .toSorted(compareAscii);

  const expectedNames = manifest.migrations.map((entry) => entry.name);
  if (
    diskMigrations.length !== expectedNames.length ||
    diskMigrations.some((name, index) => name !== expectedNames[index])
  ) {
    return yield* new CliOperatorError({
      reason: 'release_integrity_failed',
      message: 'Packaged SQL migrations directory does not match release-manifest.json.',
    });
  }

  yield* Effect.forEach(
    manifest.migrations,
    (migration) =>
      Effect.gen(function* () {
        const sqlPath = yield* resolveContainedPath(
          ctx,
          root,
          `${manifest.migrationsDir}/${migration.name}`,
          `migration ${migration.name}`,
        );
        yield* verifyFileDigest(ctx.fs, sqlPath, migration.sha256, `migration ${migration.name}`);
      }),
    { concurrency: 4 },
  );

  return undefined;
});

/**
 * Loads, decodes, and integrity-verifies all packaged entrypoints, assets, and SQL migrations.
 */
const loadVerifiedRelease = Effect.fnUntraced(function* (
  ctx: ReleaseFsContext,
  root: string,
): Effect.fn.Return<LoadedRelease, CliOperatorError> {
  const raw = yield* ctx.fs.readFileString(ctx.path.join(root, 'release-manifest.json')).pipe(
    Effect.mapError(
      () =>
        new CliOperatorError({
          reason: 'release_integrity_failed',
          message: `Missing release-manifest.json in "${root}". Run \`pnpm cli:build\` or install @tarlane/cli.`,
        }),
    ),
  );
  const manifest = yield* decodeJsonWithSchema({
    schema: ReleaseManifestSchema,
    raw,
    reason: 'release_integrity_failed',
    errorMessage: 'Release manifest failed schema validation or uses an unsupported version.',
  });
  const npmMain = yield* resolveContainedPath(
    ctx,
    root,
    manifest.entrypoints.npm.path,
    'npm Worker',
  );
  const dockerMain = yield* resolveContainedPath(
    ctx,
    root,
    manifest.entrypoints.docker.path,
    'Docker Worker',
  );
  const webMain = yield* resolveContainedPath(
    ctx,
    root,
    manifest.entrypoints.webServer.path,
    'dashboard Worker',
  );
  const webAssetsDir = yield* resolveContainedPath(
    ctx,
    root,
    manifest.entrypoints.webAssetsDir.path,
    'dashboard assets',
  );
  const migrationsDir = yield* resolveContainedPath(
    ctx,
    root,
    manifest.migrationsDir,
    'SQL migrations directory',
  );

  yield* verifyFileDigest(ctx.fs, npmMain, manifest.entrypoints.npm.sha256, 'npm Worker bundle');
  yield* verifyFileDigest(
    ctx.fs,
    dockerMain,
    manifest.entrypoints.docker.sha256,
    'Docker Worker bundle',
  );
  yield* verifyFileDigest(
    ctx.fs,
    webMain,
    manifest.entrypoints.webServer.sha256,
    'dashboard server bundle',
  );
  yield* verifyAssetsDirectory(
    ctx,
    webAssetsDir,
    manifest.entrypoints.webAssetsDir.fileCount,
    manifest.entrypoints.webAssetsDir.manifestSha256,
  );
  yield* verifyPackagedMigrations(ctx, root, migrationsDir, manifest);

  const target: TarlanePackagedTarget = {
    mode: 'packaged',
    releaseVersion: manifest.releaseVersion,
    manifestSchemaVersion: manifest.schemaVersion,
    migrationsDir,
    npmMain,
    dockerMain,
    webMain,
    webAssetsDir,
    migrations: manifest.migrations.map((entry) => ({ name: entry.name, sha256: entry.sha256 })),
  };
  return { packageRoot: root, manifest, target };
});

/**
 * Service that resolves and integrity-verifies the packaged `@tarlane/cli` release artifacts.
 */
export class ReleaseLoader extends Context.Service<ReleaseLoader, ReleaseLoaderShape>()(
  '@tarlane/cli/ReleaseLoader',
) {
  /**
   * Live implementation resolving paths from `import.meta.url` (or `explicitRoot` in tests).
   */
  static layerLive(explicitRoot?: string) {
    return Layer.effect(
      ReleaseLoader,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const ctx: ReleaseFsContext = { fs, path };
        const root = yield* discoverPackageRoot(ctx, explicitRoot);
        return {
          readPackageVersion: readVersionFromRoot(ctx, root).pipe(
            Effect.withSpan('ReleaseLoader.readPackageVersion'),
          ),
          loadRelease: loadVerifiedRelease(ctx, root).pipe(
            Effect.withSpan('ReleaseLoader.loadRelease'),
          ),
        };
      }),
    );
  }

  /**
   * In-memory test layer supplying a deterministic release fixture.
   */
  static layerTest(fixture: LoadedRelease | { readonly fail: CliOperatorError }) {
    if ('fail' in fixture) {
      return Layer.succeed(ReleaseLoader, {
        readPackageVersion: Effect.fail(fixture.fail),
        loadRelease: Effect.fail(fixture.fail),
      });
    }

    return Layer.succeed(ReleaseLoader, {
      readPackageVersion: Effect.succeed(fixture.manifest.releaseVersion),
      loadRelease: Effect.succeed(fixture),
    });
  }
}
