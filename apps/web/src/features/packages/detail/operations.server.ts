import type { ManifestSummary } from '@tarlane/npm';

import { loadPendingYanks } from '@/features/packages/quarantine.server.ts';
import { sourceRepositoryFromPackageMetadata } from '@/features/registry/redaction.server.ts';
import { decodeInput } from '@/server/runtime/bridge.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import { ResponseHeaders } from '@/server/runtime/request.server.ts';
import { PublishGrants } from '@/server/services/publish-grants.service.ts';
import { distTags, organizations, packages, packageVersions } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import {
  buildManifestSummary,
  hasManifestSummaryData,
  jsonValue,
  parseManifestSummary,
} from '@tarlane/npm';
import { ObjectStorage } from '@tarlane/storage';
import { Effect, Option, Predicate, Schema } from 'effect';

import type { PackageDetail } from './model.ts';

import { listOperationVersions } from './versions.server.ts';

/**
 * Cache header for responses that carry one user's package data.
 */
const PRIVATE_NO_STORE = 'private, no-store';

/**
 * Longest npm package name accepted, in characters.
 */
const MAX_PACKAGE_NAME_LENGTH = 214;

/**
 * Longest version accepted, in characters.
 */
const MAX_VERSION_LENGTH = 256;

/**
 * Validates package detail query input.
 */
const PackageDetailSchema = Schema.Struct({
  /**
   * Exact npm package name to load.
   */
  packageName: Schema.Trim.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MAX_PACKAGE_NAME_LENGTH),
  ),

  /**
   * Tab that will be shown, so data the tab does not use is not read. Everything is read without
   * it.
   */
  tab: Schema.optional(Schema.Literals(['package', 'tags', 'versions', 'files', 'access'])),

  /**
   * Last version of the previous page, to list the versions published before it.
   */
  versionsBefore: Schema.optional(
    Schema.Struct({
      /**
       * Version string, for versions published in the same second.
       */
      version: Schema.String.check(Schema.isMaxLength(MAX_VERSION_LENGTH)),

      /**
       * Publish time in Unix seconds.
       */
      createdAt: Schema.Int,
    }),
  ),

  /**
   * Version to include even when it is not on the listed page.
   */
  includeVersion: Schema.optional(Schema.String.check(Schema.isMaxLength(MAX_VERSION_LENGTH))),
});

/**
 * Loads package detail data for the authenticated dashboard.
 *
 * Guarded by the signed-in user check, which runs after the input is decoded and before the
 * response header is set or any query runs. The viewer's package role is resolved after the package
 * and its tags are read, as before.
 */
export const getPackageDetailHandler = Effect.fn('packageDetail.getPackageDetailHandler')(
  function* (input: unknown) {
    const data = yield* decodeInput(PackageDetailSchema)(input);
    const viewer = yield* (yield* CurrentUser).required;
    yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE);

    const packageRow = yield* findPackageRow(data.packageName);
    if (!packageRow) {
      return null;
    }

    const tagRows = yield* listDistTags(packageRow.name);
    const { rows: versionRows, older } = yield* listOperationVersions(packageRow, data);
    // A yank whose quarantine failed is finished from the version row, so the row needs to know.
    const pendingYanks =
      versionRows.length === 0 ? [] : yield* loadPendingYanks(packageRow.name, null);
    const quarantinePending = new Set(pendingYanks.flatMap((yank) => yank.yankedVersions));
    const distTagMap = Object.fromEntries(tagRows.map((tag) => [tag.tag, tag.version]));
    const detail: PackageDetail = {
      name: packageRow.name,
      visibility: packageRow.visibility,
      latestVersion: packageRow.latestVersion,
      viewerRole: yield* (yield* PublishGrants).resolvePackageRole(viewer, packageRow.name),
      metadataRev: packageRow.metadataRev,
      distTags: distTagMap,
      operation: {
        name: packageRow.name,
        visibility: packageRow.visibility,
        latestVersion: packageRow.latestVersion,
        metadataRev: packageRow.metadataRev,
        sourceRepository: sourceRepositoryFromPackageMetadata(packageRow.repositoryJson),
        organization:
          packageRow.organizationId === null
            ? null
            : {
                id: packageRow.organizationId,
                slug: packageRow.organizationSlug ?? '',
                scope: packageRow.organizationScope ?? '',
                displayName: packageRow.organizationDisplayName ?? '',
                status: packageRow.organizationStatus ?? 'active',
              },
        distTags: distTagMap,
        versions: versionRows.map((row) => ({
          version: row.version,
          status: row.status,
          deprecated: row.deprecated,
          quarantinePending: quarantinePending.has(row.version),
        })),
      },
      olderVersions: older,
      latest: null,
    };

    if (packageRow.latestVersion === null) {
      return detail;
    }

    const latest = yield* loadLatestDetail(packageRow, {
      version: packageRow.latestVersion,
      withReadme: data.tab === undefined || data.tab === 'package',
    });
    if (latest === null) {
      return detail;
    }

    detail.latest = latest;
    return detail;
  },
);

/**
 * Reads the package row with the organization that owns it, if there is one.
 */
const findPackageRow = Effect.fnUntraced(function* (packageName: string) {
  return yield* db('packages.findDetail', (client) =>
    Sql.first(
      {
        name: packages.fields.name,
        visibility: packages.fields.visibility,
        latestVersion: packages.fields.latestVersion,
        metadataRev: packages.fields.metadataRev,
        readme: packages.fields.readme,
        readmeFilename: packages.fields.readmeFilename,
        homepage: packages.fields.homepage,
        repositoryJson: packages.fields.repositoryJson,
        authorJson: packages.fields.authorJson,
        maintainersJson: packages.fields.maintainersJson,
        organizationId: Schema.NullOr(organizations.fields.id),
        organizationSlug: Schema.NullOr(organizations.fields.slug),
        organizationScope: Schema.NullOr(organizations.fields.scope),
        organizationDisplayName: Schema.NullOr(organizations.fields.displayName),
        organizationStatus: Schema.NullOr(organizations.fields.status),
      },
      client`SELECT "npm_packages"."name",
  "npm_packages"."visibility",
  "npm_packages"."latest_version" AS "latestVersion",
  "npm_packages"."metadata_rev" AS "metadataRev",
  "npm_packages"."readme",
  "npm_packages"."readme_filename" AS "readmeFilename",
  "npm_packages"."homepage",
  "npm_packages"."repository_json" AS "repositoryJson",
  "npm_packages"."author_json" AS "authorJson",
  "npm_packages"."maintainers_json" AS "maintainersJson",
  "npm_organizations"."id" AS "organizationId",
  "npm_organizations"."slug" AS "organizationSlug",
  "npm_organizations"."scope" AS "organizationScope",
  "npm_organizations"."display_name" AS "organizationDisplayName",
  "npm_organizations"."status" AS "organizationStatus"
FROM "npm_packages"
LEFT JOIN "npm_organizations" ON "npm_packages"."organization_id" = "npm_organizations"."id"
WHERE "npm_packages"."name" = ${packageName} LIMIT ${1}`,
    ),
  );
});

/**
 * Lists the dist-tags of a package, sorted by tag name.
 */
const listDistTags = Effect.fnUntraced(function* (packageName: string) {
  return yield* db('distTags.listByPackage', (client) =>
    Sql.rows(
      { tag: distTags.fields.tag, version: distTags.fields.version },
      client`SELECT "npm_dist_tags"."tag", "npm_dist_tags"."version"
FROM "npm_dist_tags"
WHERE "npm_dist_tags"."package_name" = ${packageName}
ORDER BY "npm_dist_tags"."tag"`,
    ),
  );
});

/**
 * Type of the package row that `findPackageRow` returns, once it exists.
 */
type PackageDetailRow = NonNullable<Effect.Success<ReturnType<typeof findPackageRow>>>;

/**
 * Loads the details of the latest active version, or null when that version is not active any more.
 * The README comes from R2 when it is stored there, and is only read when asked for.
 */
const loadLatestDetail = Effect.fnUntraced(function* (
  packageRow: PackageDetailRow,
  options: { readonly version: string; readonly withReadme: boolean },
) {
  const latestRow = yield* db('packageVersions.findLatestActive', (client) =>
    Sql.first(
      {
        version: packageVersions.fields.version,
        status: packageVersions.fields.status,
        activatedAt: packageVersions.fields.activatedAt,
        description: packageVersions.fields.description,
        keywordsJson: packageVersions.fields.keywordsJson,
        dependenciesJson: packageVersions.fields.dependenciesJson,
        devDependenciesJson: packageVersions.fields.devDependenciesJson,
        peerDependenciesJson: packageVersions.fields.peerDependenciesJson,
        optionalDependenciesJson: packageVersions.fields.optionalDependenciesJson,
        license: packageVersions.fields.license,
        gitHead: packageVersions.fields.gitHead,
        manifestJson: packageVersions.fields.manifestJson,
        manifestSummaryJson: packageVersions.fields.manifestSummaryJson,
        readmeR2Key: packageVersions.fields.readmeR2Key,
        readmeFilename: packageVersions.fields.readmeFilename,
      },
      client`SELECT "npm_package_versions"."version",
  "npm_package_versions"."status",
  "npm_package_versions"."activated_at" AS "activatedAt",
  "npm_package_versions"."description",
  "npm_package_versions"."keywords_json" AS "keywordsJson",
  "npm_package_versions"."dependencies_json" AS "dependenciesJson",
  "npm_package_versions"."dev_dependencies_json" AS "devDependenciesJson",
  "npm_package_versions"."peer_dependencies_json" AS "peerDependenciesJson",
  "npm_package_versions"."optional_dependencies_json" AS "optionalDependenciesJson",
  "npm_package_versions"."license",
  "npm_package_versions"."git_head" AS "gitHead",
  "npm_package_versions"."manifest_json" AS "manifestJson",
  "npm_package_versions"."manifest_summary_json" AS "manifestSummaryJson",
  "npm_package_versions"."readme_r2_key" AS "readmeR2Key",
  "npm_package_versions"."readme_filename" AS "readmeFilename"
FROM "npm_package_versions"
WHERE (("npm_package_versions"."package_name" = ${packageRow.name}) AND ("npm_package_versions"."version" = ${options.version}) AND ("npm_package_versions"."status" = ${'active'})) LIMIT ${1}`,
    ),
  );
  if (!latestRow) {
    return null;
  }

  return {
    version: latestRow.version,
    status: latestRow.status,
    activatedAt: latestRow.activatedAt,
    description: latestRow.description,
    keywords: stringArrayFromJson(latestRow.keywordsJson),
    dependencies: stringRecordFromJson(latestRow.dependenciesJson),
    devDependencies: stringRecordFromJson(latestRow.devDependenciesJson),
    peerDependencies: stringRecordFromJson(latestRow.peerDependenciesJson),
    optionalDependencies: stringRecordFromJson(latestRow.optionalDependenciesJson),
    license: latestRow.license,
    gitHead: latestRow.gitHead,
    manifestSummary: manifestSummaryFromJson(latestRow.manifestSummaryJson, {
      manifestJson: latestRow.manifestJson,
      packageAuthorJson: packageRow.authorJson,
      packageHomepage: packageRow.homepage,
      packageMaintainersJson: packageRow.maintainersJson,
      packageRepositoryJson: packageRow.repositoryJson,
    }),
    readme: options.withReadme
      ? yield* hydrateReadme({
          legacyReadme: packageRow.readme,
          legacyReadmeFilename: packageRow.readmeFilename,
          versionReadmeFilename: latestRow.readmeFilename,
          readmeR2Key: latestRow.readmeR2Key,
        })
      : { content: null, filename: null, source: 'missing' as const },
  };
});

/**
 * Legacy package-level metadata used when a version summary was not backfilled.
 */
type ManifestSummaryFallbackInput = {
  /**
   * Stored package manifest JSON for the selected version.
   */
  manifestJson: string;

  /**
   * Package-level homepage copied from older publish metadata.
   */
  packageHomepage: string | null;

  /**
   * Package-level repository JSON copied from older publish metadata.
   */
  packageRepositoryJson: string | null;

  /**
   * Package-level author JSON copied from older publish metadata.
   */
  packageAuthorJson: string | null;

  /**
   * Package-level maintainers JSON copied from older publish metadata.
   */
  packageMaintainersJson: string;
};

/**
 * Parses the stored manifest summary JSON into the dashboard-safe shape.
 */
function manifestSummaryFromJson(
  json: string,
  fallback?: ManifestSummaryFallbackInput,
): ManifestSummary {
  const summary = parseManifestSummary(json);
  if (summary !== null && (fallback === undefined || hasManifestSummaryData(summary))) {
    return summary;
  }

  return fallback
    ? manifestSummaryFromFallback(fallback)
    : buildManifestSummary({ manifest: {}, maintainers: [] });
}

/**
 * Narrows a `Schema.Json` value to a readonly JSON array.
 */
function isJsonArray(value: Schema.Json | undefined): value is ReadonlyArray<Schema.Json> {
  return Array.isArray(value);
}

/**
 * Derives package detail metadata for versions that predate manifest summaries.
 */
function manifestSummaryFromFallback(input: ManifestSummaryFallbackInput): ManifestSummary {
  const manifest = parseJson(input.manifestJson);
  const manifestRecord: Schema.JsonObject = Schema.is(Schema.JsonObject)(manifest) ? manifest : {};
  const packageMaintainers = parseJson(input.packageMaintainersJson);
  const summary = buildManifestSummary({
    manifest: manifestRecord,
    maintainers: maintainersFor(manifestRecord, packageMaintainers),
  });
  // Older versions predate manifest summaries; fill gaps from package-level metadata.
  return {
    ...summary,
    author: summary.author ?? jsonValue(parseJson(input.packageAuthorJson)),
    homepage: summary.homepage ?? input.packageHomepage,
    repository: summary.repository ?? jsonValue(parseJson(input.packageRepositoryJson)),
  };
}

/**
 * Picks the maintainers of a version: the manifest's own list when it has one, otherwise the
 * package-level list, otherwise none.
 */
function maintainersFor(
  manifest: Schema.JsonObject,
  packageMaintainers: Schema.Json,
): ReadonlyArray<Schema.Json> {
  if (isJsonArray(manifest.maintainers)) {
    return manifest.maintainers;
  }

  return isJsonArray(packageMaintainers) ? packageMaintainers : [];
}

/**
 * Parses a JSON string array and filters malformed entries.
 */
function stringArrayFromJson(json: string): Array<string> {
  return stringArray(parseJson(json));
}

/**
 * Parses a JSON string map and filters malformed entries.
 */
function stringRecordFromJson(json: string): Record<string, string> {
  return stringRecord(parseJson(json));
}

/**
 * Hydrates version README content from R2 with a legacy package fallback. A failed R2 read falls
 * back to the legacy README.
 */
const hydrateReadme = Effect.fnUntraced(function* ({
  legacyReadme,
  legacyReadmeFilename,
  readmeR2Key,
  versionReadmeFilename,
}: {
  legacyReadme: string | null;
  legacyReadmeFilename: string | null;
  readmeR2Key: string | null;
  versionReadmeFilename: string | null;
}): Effect.fn.Return<NonNullable<PackageDetail['latest']>['readme'], never, ObjectStorage> {
  if (readmeR2Key) {
    const storage = yield* ObjectStorage;
    const content = yield* storage.get(readmeR2Key).pipe(
      Effect.flatMap((object) =>
        object === null
          ? Effect.succeed(null)
          : Effect.tryPromise({
              try: () => object.text(),
              catch: () => null,
            }),
      ),
      // Fall back to legacy package README below.
      Effect.orElseSucceed((): string | null => null),
    );
    if (typeof content === 'string') {
      return { content, filename: versionReadmeFilename, source: 'version' };
    }
  }

  if (legacyReadme) {
    return { content: legacyReadme, filename: legacyReadmeFilename, source: 'legacy-package' };
  }

  return { content: null, filename: null, source: 'missing' };
});

/**
 * JSON decoder that validates any JSON value from its serialized text.
 */
const decodeJsonText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

/**
 * Parses JSON while treating invalid payloads as missing data.
 */
function parseJson(json: string | null | undefined): Schema.Json {
  if (typeof json !== 'string') {
    return null;
  }

  return Option.getOrElse(decodeJsonText(json), (): Schema.Json => null);
}

/**
 * Returns only string entries from an unknown array value.
 */
function stringArray(value: unknown): Array<string> {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

/**
 * Returns only string-valued entries from an unknown object value.
 */
function stringRecord(value: unknown): Record<string, string> {
  if (!Predicate.isObject(value)) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}
