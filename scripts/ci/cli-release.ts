import { Schema } from 'effect';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

/**
 * GitHub `owner/name` that builds and publishes `@tarlane/cli`.
 */
const RELEASE_REPOSITORY = 'sandrinodm/tarlane';

/**
 * Git ref prefix of the tags that publish `@tarlane/cli`.
 */
const RELEASE_TAG_PREFIX = 'refs/tags/cli-v';

/**
 * `repository` metadata the published manifest must carry. npm compares its URL with the GitHub
 * repository in the provenance statement.
 */
const EXPECTED_REPOSITORY = {
  /**
   * Version control system npm expects next to the URL.
   */
  type: 'git',

  /**
   * Clone URL in the normalized form npm writes to the registry.
   */
  url: `git+https://github.com/${RELEASE_REPOSITORY}.git`,

  /**
   * Workspace directory that holds the package source.
   */
  directory: 'apps/cli',
};

/**
 * Fields read from `npm pack --json`, which reports one entry per packed spec.
 */
const NpmPackReport = Schema.fromJsonString(
  Schema.Tuple([
    Schema.Struct({
      /**
       * Package name in the manifest npm read.
       */
      name: Schema.String,

      /**
       * Package version in the manifest npm read.
       */
      version: Schema.String,

      /**
       * SHA-512 subresource integrity of the tarball bytes npm read.
       */
      integrity: Schema.String,
    }),
  ]),
);

/**
 * Decodes the stdout of `npm pack --json`.
 */
const decodeNpmPackReport = Schema.decodeUnknownSync(NpmPackReport);

/**
 * Rejects a package manifest whose `repository` differs from the release repository.
 */
export function assertReleaseRepository(manifest: { readonly repository?: unknown }) {
  if (!isDeepStrictEqual(manifest.repository, EXPECTED_REPOSITORY)) {
    throw new Error(
      `@tarlane/cli must declare repository ${JSON.stringify(EXPECTED_REPOSITORY)} (found ${JSON.stringify(manifest.repository)}).`,
    );
  }
}

/**
 * Rejects a release tag that does not match the package version or was pushed to another
 * repository. Branch and pull request refs pass, since they never publish.
 */
export function assertReleaseRef(options: {
  readonly ref: string;
  readonly repository: string;
  readonly version: string;
}) {
  if (!options.ref.startsWith(RELEASE_TAG_PREFIX)) {
    return;
  }

  const tagVersion = options.ref.slice(RELEASE_TAG_PREFIX.length);
  if (tagVersion !== options.version) {
    throw new Error(
      `Tag cli-v${tagVersion} does not match apps/cli/package.json (${options.version}).`,
    );
  }

  if (options.repository !== RELEASE_REPOSITORY) {
    throw new Error(
      `@tarlane/cli is released from ${RELEASE_REPOSITORY}, not "${options.repository}".`,
    );
  }
}

/**
 * Checks that npm resolved the local tarball itself: same package, same version, same bytes.
 */
export function assertNpmPackReport(options: {
  readonly report: string;
  readonly tarball: Uint8Array;
  readonly version: string;
}) {
  const [packed] = decodeNpmPackReport(options.report);
  if (packed.name !== '@tarlane/cli' || packed.version !== options.version) {
    throw new Error(`npm read unexpected package ${packed.name}@${packed.version}.`);
  }

  const integrity = `sha512-${createHash('sha512').update(options.tarball).digest('base64')}`;
  if (packed.integrity !== integrity) {
    throw new Error(`npm read different bytes: expected ${integrity}, got ${packed.integrity}.`);
  }
}
