import type { DailyDownloads, TarEntry } from '@tarlane/npm';

import { decodeInput } from '@/server/runtime/bridge.server.ts';
import { WebConfig } from '@/server/runtime/config.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import { ResponseHeaders } from '@/server/runtime/request.server.ts';
import { attachments } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { MAX_UNPACKED_TARBALL_BYTES, parseDownloadPeriod, parsePackageName } from '@tarlane/npm';
import { fetchDailyDownloads, listGzipTarEntries, readGzipTarEntry } from '@tarlane/npm/effect';
import { ObjectStorage } from '@tarlane/storage';
import { DateTime, Effect, Option, Schema, SchemaGetter, SchemaIssue } from 'effect';

import type { PackageDownloads, PackageFileContent, PackageFileEntry } from './model.ts';

/**
 * Largest file shown in the viewer.
 */
const MAX_VIEW_BYTES = 512 * 1024;

/**
 * Longest npm package name accepted, in characters.
 */
const MAX_PACKAGE_NAME_LENGTH = 214;

/**
 * Longest version string accepted, in characters.
 */
const MAX_VERSION_LENGTH = 256;

/**
 * Longest path inside a tarball accepted, in characters.
 */
const MAX_TARBALL_PATH_LENGTH = 4096;

/**
 * Number of trailing days that make up the "last week" download total.
 */
const LAST_WEEK_DAYS = 7;

/**
 * How long the package page waits for Analytics Engine before it shows no download statistics.
 */
const DOWNLOADS_TIMEOUT = '5 seconds';

/**
 * Cache header for responses that carry one user's package data.
 */
const PRIVATE_NO_STORE = 'private, no-store';

/**
 * Validates an npm package name with the registry parser and yields its normalized form.
 */
const PackageNameSchema = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_PACKAGE_NAME_LENGTH),
).pipe(
  Schema.decodeTo(Schema.String, {
    decode: SchemaGetter.transformEffect((value: string) => {
      const parsed = parsePackageName(value);
      return parsed === null
        ? Effect.fail(
            new SchemaIssue.InvalidValue({ message: 'Enter a valid npm package name.' }, value),
          )
        : Effect.succeed(parsed.normalizedName);
    }),
    encode: SchemaGetter.passthrough(),
  }),
);

/**
 * Validates package version input.
 */
const PackageVersionSchema = Schema.Struct({
  /**
   * Normalized npm package name.
   */
  packageName: PackageNameSchema,

  /**
   * Published version string.
   */
  version: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_VERSION_LENGTH)),
});

/**
 * Validates package file input.
 */
const PackageFileSchema = Schema.Struct({
  ...PackageVersionSchema.fields,

  /**
   * File path inside the published package tarball.
   */
  path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_TARBALL_PATH_LENGTH)),
});

/**
 * Validates combined package file listing and optional file preview input.
 */
const PackageFilesBrowseSchema = Schema.Struct({
  ...PackageVersionSchema.fields,

  /**
   * Optional file path inside the published package tarball to preview.
   */
  path: Schema.optional(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_TARBALL_PATH_LENGTH)),
  ),
});

/**
 * Validates download query input.
 */
const PackageDownloadsSchema = Schema.Struct({
  /**
   * Normalized npm package name.
   */
  packageName: PackageNameSchema,
});

/**
 * Sums download counts across a slice of daily download records.
 */
function sumDownloads(items: ReadonlyArray<DailyDownloads>): number {
  return items.reduce((sum, day) => sum + day.downloads, 0);
}

/**
 * Lists the files in a published version's tarball.
 *
 * Guarded by the signed-in user check, which runs after the input is decoded and before the
 * response header is set or any data is read. Streams the gzipped tarball without buffering the
 * unpacked archive and deduplicates duplicate normalized paths last-wins.
 */
export const listPackageFilesHandler = Effect.fn('packageFiles.listPackageFilesHandler')(function* (
  input: unknown,
) {
  const data = yield* decodeInput(PackageVersionSchema)(input);
  yield* (yield* CurrentUser).required;
  yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE);
  const r2Key = yield* findTarballKey(data.packageName, data.version);
  return r2Key === null ? null : yield* listTarballEntries(r2Key);
});

/**
 * Reads one file from a published version for the dashboard viewer.
 *
 * Guarded by the signed-in user check, which runs after the input is decoded and before the
 * response header is set or any data is read. Streams the gzipped tarball with last-wins regular
 * file resolution and retains at most {@link MAX_VIEW_BYTES}.
 */
export const readPackageFileHandler = Effect.fn('packageFiles.readPackageFileHandler')(function* (
  input: unknown,
) {
  const data = yield* decodeInput(PackageFileSchema)(input);
  yield* (yield* CurrentUser).required;
  yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE);
  const r2Key = yield* findTarballKey(data.packageName, data.version);
  return r2Key === null ? null : yield* readTarballFile(r2Key, data.path);
});

/**
 * Loads the file listing and optional file preview for a published version sequentially so the
 * dashboard never runs two tarball decompression streams concurrently.
 */
export const browsePackageFilesHandler = Effect.fn('packageFiles.browsePackageFilesHandler')(
  function* (input: unknown) {
    const data = yield* decodeInput(PackageFilesBrowseSchema)(input);
    yield* (yield* CurrentUser).required;
    yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE);
    const r2Key = yield* findTarballKey(data.packageName, data.version);
    if (r2Key === null) {
      return { entries: null, contents: null };
    }

    const entries = yield* listTarballEntries(r2Key);
    if (
      entries === null ||
      data.path === undefined ||
      !entries.some((entry) => entry.type === 'file' && entry.path === data.path)
    ) {
      return { entries, contents: null };
    }

    const contents = yield* readTarballFile(r2Key, data.path);
    return { entries, contents };
  },
);

/**
 * Loads download counts for the last 30 days from Analytics Engine.
 *
 * Guarded by the signed-in user check, which runs after the input is decoded and before the
 * response header is set or Analytics Engine is queried. A failing query degrades to "not
 * available" instead of failing the page.
 */
export const getPackageDownloadsHandler = Effect.fn('packageFiles.getPackageDownloadsHandler')(
  function* (input: unknown) {
    const data = yield* decodeInput(PackageDownloadsSchema)(input);
    yield* (yield* CurrentUser).required;
    yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE);
    const analytics = (yield* WebConfig).analytics;
    if (Option.isNone(analytics)) {
      return { configured: false } satisfies PackageDownloads;
    }

    const period = parseDownloadPeriod('last-month', DateTime.toDateUtc(yield* DateTime.now));
    // The query is a fixed Cloudflare host; any failure means "no data".
    const days =
      period === null
        ? null
        : yield* fetchDailyDownloads(analytics.value, data.packageName, period).pipe(
            Effect.timeout(DOWNLOADS_TIMEOUT),
            Effect.orElseSucceed(() => null),
          );
    if (days === null) {
      return {
        configured: true,
        available: false,
        lastWeek: 0,
        lastMonth: 0,
        days: [],
      } satisfies PackageDownloads;
    }

    return {
      configured: true,
      available: true,
      lastWeek: sumDownloads(days.slice(-LAST_WEEK_DAYS)),
      lastMonth: sumDownloads(days),
      days: [...days],
    } satisfies PackageDownloads;
  },
);

/**
 * Deduplicates tar entries by normalized path using last-wins semantics while preventing directory
 * entries from shadowing regular files at the same path.
 */
function deduplicateTarEntries(entries: ReadonlyArray<TarEntry>): Array<PackageFileEntry> {
  const byPath = new Map<string, PackageFileEntry>();
  for (const { path, type, size } of entries) {
    const existing = byPath.get(path);
    if (existing !== undefined && existing.type === 'file' && type !== 'file') {
      continue;
    }

    byPath.set(path, { path, type, size });
  }

  return [...byPath.values()];
}

/**
 * Finds the stored tarball R2 key for an active package version.
 */
const findTarballKey = Effect.fnUntraced(function* (packageName: string, version: string) {
  const row = yield* db('attachments.findTarball', (client) =>
    Sql.first(
      { r2Key: attachments.fields.r2Key },
      client`SELECT "npm_attachments"."r2_key" AS "r2Key"
FROM "npm_attachments"
INNER JOIN "npm_package_versions" ON (("npm_package_versions"."package_name" = "npm_attachments"."package_name") AND ("npm_package_versions"."version" = "npm_attachments"."version") AND ("npm_package_versions"."status" = ${'active'}))
WHERE (("npm_attachments"."package_name" = ${packageName}) AND ("npm_attachments"."version" = ${version}) AND ("npm_attachments"."kind" = ${'tarball'})) LIMIT ${1}`,
    ),
  );
  return row?.r2Key ?? null;
});

/**
 * Wraps an untyped R2 `ReadableStream` into a strictly typed `ReadableStream<Uint8Array>`.
 */
function asByteStream(source: ReadableStream<unknown>): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let closed = false;
  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      const chunk = await reader.read();
      if (closed) {
        return;
      }

      if (chunk.done) {
        closed = true;
        reader.releaseLock();
        controller.close();
        return;
      }

      if (ArrayBuffer.isView(chunk.value)) {
        controller.enqueue(
          new Uint8Array(chunk.value.buffer, chunk.value.byteOffset, chunk.value.byteLength),
        );
        return;
      }

      if (chunk.value instanceof ArrayBuffer) {
        controller.enqueue(new Uint8Array(chunk.value));
        return;
      }

      closed = true;
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
      controller.error(new TypeError('Unexpected non-binary chunk in R2 object stream'));
    },
    cancel: async (reason) => {
      if (!closed) {
        closed = true;
        await reader.cancel(reason).catch(() => undefined);
        reader.releaseLock();
      }
    },
  });
}

/**
 * Opens a stored tarball stream from R2 after verifying its compressed byte size fits within the
 * decompression budget.
 */
const openTarballStream = Effect.fnUntraced(function* (r2Key: string) {
  const object = yield* (yield* ObjectStorage).get(r2Key).pipe(Effect.orDie);
  if (object === null) {
    return null;
  }

  if (object.size > MAX_UNPACKED_TARBALL_BYTES) {
    yield* Effect.promise(() => object.body.cancel()).pipe(Effect.ignore);
    return null;
  }

  return asByteStream(object.body);
});

/**
 * Streams a tarball's entry headers without buffering the unpacked archive.
 */
const listTarballEntries = Effect.fnUntraced(function* (r2Key: string) {
  const stream = yield* openTarballStream(r2Key);
  if (stream === null) {
    return null;
  }

  // A tarball that cannot be read or unpacked counts as missing.
  const entries = yield* listGzipTarEntries(stream, {
    maxBytes: MAX_UNPACKED_TARBALL_BYTES,
  }).pipe(Effect.orElseSucceed(() => null));
  return entries === null ? null : deduplicateTarEntries(entries);
});

/**
 * Streams one regular file from a tarball without buffering the unpacked archive.
 */
const readTarballFile = Effect.fnUntraced(function* (r2Key: string, path: string) {
  const stream = yield* openTarballStream(r2Key);
  if (stream === null) {
    return null;
  }

  // A tarball that cannot be read or unpacked counts as missing.
  const streamed = yield* readGzipTarEntry(stream, path, {
    maxBytes: MAX_UNPACKED_TARBALL_BYTES,
    maxFileBytes: MAX_VIEW_BYTES,
  }).pipe(Effect.orElseSucceed(() => null));
  if (streamed === null) {
    return null;
  }

  // Invalid UTF-8 means a binary file: no text.
  const text = yield* Effect.try({
    try: () =>
      new TextDecoder('utf-8', { fatal: true }).decode(streamed.bytes, {
        stream: streamed.truncated,
      }),
    catch: () => null,
  }).pipe(Effect.orElseSucceed((): string | null => null));
  return {
    path: streamed.entry.path,
    size: streamed.entry.size,
    text,
    truncated: streamed.truncated,
  } satisfies PackageFileContent;
});
