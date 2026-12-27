import { packageVersions } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { Effect, Option, Schema } from 'effect';

/**
 * Schema for extracting summary fields from a stored npm version manifest JSON string.
 */
const ManifestSummarySchema = Schema.Struct({
  /**
   * Package description field from the manifest.
   */
  description: Schema.optionalKey(Schema.Unknown),

  /**
   * Package homepage field from the manifest.
   */
  homepage: Schema.optionalKey(Schema.Unknown),

  /**
   * Package license field from the manifest.
   */
  license: Schema.optionalKey(Schema.Unknown),

  /**
   * Package repository metadata from the manifest.
   */
  repository: Schema.optionalKey(Schema.Unknown),

  /**
   * Package author metadata from the manifest.
   */
  author: Schema.optionalKey(Schema.Unknown),

  /**
   * Package keywords field from the manifest.
   */
  keywords: Schema.optionalKey(Schema.Unknown),
});

/**
 * Decodes a stored manifest JSON string into its summary fields, returning `None` for unreadable or
 * non-object manifests.
 */
const decodeManifestSummary = Schema.decodeUnknownOption(
  Schema.fromJsonString(ManifestSummarySchema),
);

/**
 * Returns only string-valued manifest entries.
 */
function manifestText(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/**
 * Package summary fields extracted from the latest version manifest.
 */
export type PackageManifestFields = {
  /**
   * Package description text, or null when missing or non-string.
   */
  description: string | null;

  /**
   * Package homepage URL, or null when missing or non-string.
   */
  homepage: string | null;

  /**
   * Package license string, or null when missing or non-string.
   */
  license: string | null;

  /**
   * JSON-encoded repository metadata, or null when absent.
   */
  repositoryJson: string | null;

  /**
   * JSON-encoded author metadata, or null when absent.
   */
  authorJson: string | null;

  /**
   * JSON-encoded keywords array.
   */
  keywordsJson: string;
};

/**
 * Package summary fields taken from the latest version manifest. Missing, unreadable, and
 * non-object manifests clear its version-owned fields.
 */
export function packageFieldsFromManifest(manifestJson: string | null): PackageManifestFields {
  const manifest =
    manifestJson === null ? {} : Option.getOrElse(decodeManifestSummary(manifestJson), () => ({}));
  return {
    description: manifestText(manifest.description),
    homepage: manifestText(manifest.homepage),
    license: manifestText(manifest.license),
    repositoryJson: manifest.repository === undefined ? null : JSON.stringify(manifest.repository),
    authorJson: manifest.author === undefined ? null : JSON.stringify(manifest.author),
    keywordsJson: JSON.stringify(Array.isArray(manifest.keywords) ? manifest.keywords : []),
  };
}

/**
 * Reads the summary to install with a replacement latest tag. The caller guards the package
 * revision in the same batch that updates the tag and summary.
 */
export const replacementPackageFields = Effect.fn('Npm.replacementPackageFields')(function* (
  packageName: string,
  version: string | null,
) {
  if (version === null) {
    return packageFieldsFromManifest(null);
  }

  const database = yield* Database;
  const row = yield* database.query('npm.latestManifest', (db) =>
    Sql.first(
      { manifestJson: packageVersions.fields.manifestJson },
      db`SELECT manifest_json AS "manifestJson" FROM npm_package_versions
 WHERE package_name = ${packageName} AND version = ${version} AND status = 'active'`,
    ),
  );
  return packageFieldsFromManifest(row?.manifestJson ?? null);
});
