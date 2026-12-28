import { db } from '@/server/runtime/db.server.ts';
import { nowSeconds } from '@/server/utils.server.ts';
import { compareSemverVersions } from '@tarlane/npm';
import { nextMetadataRevision, reindexNpmPackage } from '@tarlane/npm/registry';
import { Effect, Schema } from 'effect';

/**
 * Encoder for change-feed JSON object payloads.
 */
const encodeJsonObject = Schema.encodeSync(Schema.fromJsonString(Schema.JsonObject));

/**
 * Returns a manifest copy with deprecation metadata applied.
 */
export function withDeprecated(value: Schema.Json, deprecated: string | null): Schema.JsonObject {
  const manifest: Record<string, Schema.Json> = {};
  if (Schema.is(Schema.JsonObject)(value)) {
    for (const [key, entry] of Object.entries(value)) {
      manifest[key] = entry;
    }
  }

  if (deprecated === null) {
    delete manifest.deprecated;
  } else {
    manifest.deprecated = deprecated;
  }

  return manifest;
}

/**
 * Returns the highest version by semver precedence, or null when there are none.
 */
export function newestVersion(versions: Array<string>): string | null {
  return versions.reduce<string | null>(
    (newest, version) =>
      newest === null || compareSemverVersions(version, newest) > 0 ? version : newest,
    null,
  );
}

/**
 * Builds the package columns for a metadata revision bump together with the npm hook event it
 * represents, so the change feed records the event for exactly this revision.
 */
export const changeEventColumns = Effect.fnUntraced(function* (
  currentRev: string,
  event: string,
  change: Schema.JsonObject,
) {
  const metadataRev = yield* nextMetadataRevision(currentRev);
  return {
    metadataRev,
    changeEvent: event,
    changeJson: encodeJsonObject(change),
    changeEventRev: metadataRev,
  };
});

/**
 * Builds the change event columns for a yank or purge of `versions`, which name the first version
 * and, when several are affected, all of them.
 */
export const unpublishChange = Effect.fnUntraced(function* (
  currentRev: string,
  versions: Array<string>,
) {
  const firstVersion = versions[0];
  let payload: Schema.JsonObject;
  if (firstVersion === undefined) {
    payload = {};
  } else if (versions.length > 1) {
    payload = { version: firstVersion, versions };
  } else {
    payload = { version: firstVersion };
  }

  return yield* changeEventColumns(currentRev, 'package:unpublish', payload);
});

/**
 * Rebuilds the search index of a package after a dashboard mutation.
 */
export const reindexPackage = Effect.fnUntraced(function* (packageName: string) {
  const now = yield* nowSeconds;
  yield* db('npmSearch.reindex', (client) => reindexNpmPackage(client, packageName, now));
});
