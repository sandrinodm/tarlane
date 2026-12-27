import type { PackageName } from '@tarlane/npm';

import { listGzipTarEntries, readGzipTarEntry } from '@tarlane/npm/effect';
import { ObjectStorage, StorageError } from '@tarlane/storage';
import { Effect } from 'effect';

import type { TarEntry } from './tarball.ts';

import { authorizePackageRead } from '../auth/package-read.ts';
import { RegistryError } from '../runtime/errors.ts';
import { getVersionTarball } from './metadata/index.ts';
import { asByteStream } from './publish/tarball-storage.ts';

/**
 * Largest file the file browser serves, in bytes (10 MiB). A file is held in memory while its
 * tarball is read, because a later entry can replace it.
 */
const MAX_BROWSED_FILE_BYTES = 10 * 1024 * 1024;

/**
 * File listing of one published version streamed from its tarball.
 */
type VersionFileList = {
  /**
   * Concrete version the request resolved to.
   */
  version: string;

  /**
   * Whether the request named that exact version (so results are immutable).
   */
  exact: boolean;

  /**
   * Regular files and directories in the archive, deduplicated last-wins by path.
   */
  entries: Array<TarEntry>;
};

/**
 * Single file streamed from a published version's tarball.
 */
type VersionFileContent = {
  /**
   * Concrete version the request resolved to.
   */
  version: string;

  /**
   * Whether the request named that exact version (so results are immutable).
   */
  exact: boolean;

  /**
   * File bytes, or null when the version has no regular file at the requested path.
   */
  content: Uint8Array | null;
};

/**
 * Stream wrapper that captures underlying R2 read failures so they stay `StorageError`s instead of
 * being misclassified as corrupt gzip archives.
 */
type MonitoredTarballStream = {
  /**
   * Byte stream forwarded into the streaming tar reader.
   */
  stream: ReadableStream<Uint8Array>;

  /**
   * Returns the captured R2 read failure when the source stream errored before EOF.
   */
  failure: () => { cause: unknown } | undefined;
};

/**
 * Resolves a published version's tarball metadata, verifies read access, and opens its R2 body.
 */
const openVersionTarball = Effect.fnUntraced(function* (
  packageName: PackageName,
  versionOrTag: string,
) {
  const tarball = yield* getVersionTarball(packageName.normalizedName, versionOrTag);
  if (tarball === null) {
    return yield* RegistryError.notFound('version not found');
  }

  yield* authorizePackageRead(packageName, tarball.visibility);
  const storage = yield* ObjectStorage;
  const object = yield* storage.get(tarball.r2Key);
  if (object === null) {
    return yield* RegistryError.create(
      500,
      'storage_error',
      'tarball object missing',
      'E_STORAGE_FAILED',
    );
  }

  return {
    version: tarball.version,
    exact: tarball.exact,
    r2Key: tarball.r2Key,
    body: asByteStream(object.body),
  };
});

/**
 * Lists regular files and directories in a published version's tarball by streaming decompression
 * without buffering the full archive in memory. Duplicate paths are deduplicated last-wins to match
 * npm extraction semantics.
 *
 * Only versions published to this registry are browsable; upstream passthrough packages are not
 * unpacked here.
 */
export const listVersionFiles = Effect.fn('listVersionFiles')(function* (
  packageName: PackageName,
  versionOrTag: string,
) {
  const opened = yield* openVersionTarball(packageName, versionOrTag);
  const source = monitorTarballReads(opened.body);
  const rawEntries = yield* listGzipTarEntries(source.stream).pipe(
    Effect.catchTags({
      TarballCorrupt: () => mapTarballStreamError(opened.r2Key, source.failure()),
      TarballTooLarge: () => Effect.fail(invalidTarballError()),
    }),
  );
  return {
    version: opened.version,
    exact: opened.exact,
    entries: dedupeTarEntriesLastWins(rawEntries),
  } satisfies VersionFileList;
});

/**
 * Streams one regular file from a published version's tarball without buffering the full archive,
 * resolving duplicate archive paths last-wins to match npm extraction semantics. A file over
 * {@link MAX_BROWSED_FILE_BYTES} fails with a 413; it is still in the tarball.
 */
export const readVersionFile = Effect.fn('readVersionFile')(function* (
  packageName: PackageName,
  versionOrTag: string,
  path: string,
) {
  const opened = yield* openVersionTarball(packageName, versionOrTag);
  const source = monitorTarballReads(opened.body);
  const file = yield* readGzipTarEntry(source.stream, path, {
    maxFileBytes: MAX_BROWSED_FILE_BYTES,
  }).pipe(
    Effect.catchTags({
      TarballCorrupt: () => mapTarballStreamError(opened.r2Key, source.failure()),
      TarballTooLarge: () => Effect.fail(invalidTarballError()),
    }),
  );
  if (file?.truncated === true) {
    return yield* RegistryError.create(
      413,
      'payload_too_large',
      `file exceeds ${MAX_BROWSED_FILE_BYTES} bytes; download the tarball instead`,
      'E_PAYLOAD_TOO_LARGE',
    );
  }

  return {
    version: opened.version,
    exact: opened.exact,
    content: file?.bytes ?? null,
  } satisfies VersionFileContent;
});

/**
 * Deduplicates tar entries last-wins so file listings agree with npm extraction and last-wins file
 * reads.
 */
function dedupeTarEntriesLastWins(entries: ReadonlyArray<TarEntry>): Array<TarEntry> {
  const byPath = new Map<string, TarEntry>();
  for (const entry of entries) {
    byPath.set(entry.path, entry);
  }

  return [...byPath.values()];
}

/**
 * Preserves R2 read failures as `StorageError` and maps corrupt archives to 422.
 */
function mapTarballStreamError(
  r2Key: string,
  readFailure: { cause: unknown } | undefined,
): Effect.Effect<never, StorageError | RegistryError> {
  return Effect.fail(
    readFailure === undefined
      ? invalidTarballError()
      : new StorageError({ operation: 'readTarball', key: r2Key, cause: readFailure.cause }),
  );
}

/**
 * Builds the 422 error for a tarball that cannot be unpacked.
 */
function invalidTarballError(): RegistryError {
  return RegistryError.create(
    422,
    'unprocessable',
    'tarball could not be unpacked',
    'E_TARBALL_INVALID',
  );
}

/**
 * Wraps an R2 body stream so mid-stream transport failures are recorded before
 * `DecompressionStream` turns them into a generic decompression error.
 */
function monitorTarballReads(body: ReadableStream<Uint8Array>): MonitoredTarballStream {
  const reader = body.getReader();
  let failed: { cause: unknown } | undefined;
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      try {
        const chunk = await reader.read();
        if (closed) {
          return;
        }

        if (chunk.done) {
          closed = true;
          reader.releaseLock();
          controller.close();
        } else {
          controller.enqueue(chunk.value);
        }
      } catch (cause) {
        if (!closed) {
          failed = { cause };
          closed = true;
          reader.releaseLock();
          controller.error(cause);
        }
      }
    },
    cancel: async (reason) => {
      if (!closed) {
        closed = true;
        await reader.cancel(reason).catch(() => undefined);
        reader.releaseLock();
      }
    },
  });
  return { stream, failure: () => failed };
}

/**
 * Content type for a browsed file.
 */
export { packageFileContentType as fileContentType } from '@tarlane/npm';
