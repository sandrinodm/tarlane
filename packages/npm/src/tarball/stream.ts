import type { TarEntry } from './header.ts';
import type { TarReader } from './reader.ts';
import type { TarEntryHeader } from './walk.ts';

import { isSafeTarPath, MAX_UNPACKED_TARBALL_BYTES } from './header.ts';
import { MAX_TAR_ENTRIES } from './path.ts';
import { assertDecompressionLimit, withTarReader } from './reader.ts';
import { walkTar } from './walk.ts';

/**
 * Limits for streaming tar entries from a gzipped archive.
 */
export type TarStreamOptions = {
  /**
   * Maximum expanded bytes accepted before failing with {@link TarballTooLarge}. Defaults to
   * {@link MAX_UNPACKED_TARBALL_BYTES}.
   */
  maxBytes?: number;

  /**
   * Maximum tar entries accepted before stopping. Defaults to {@link MAX_TAR_ENTRIES}.
   */
  maxEntries?: number;

  /**
   * Abort signal passed to the gzip decompression stream.
   */
  signal?: AbortSignal;
};

/**
 * Limits for streaming a single file entry from a gzipped tar archive.
 */
export type TarEntryReadOptions = TarStreamOptions & {
  /**
   * Maximum content bytes retained for the matched file. When omitted, the full file is retained
   * within `maxBytes`.
   */
  maxFileBytes?: number;
};

/**
 * One regular file streamed from a gzipped tar archive without buffering the whole archive.
 */
export type StreamedTarFile = {
  /**
   * Metadata for the matched tar entry.
   */
  entry: TarEntry;

  /**
   * Retained file bytes, capped at `maxFileBytes` when configured.
   */
  bytes: Uint8Array;

  /**
   * Whether the file exceeded `maxFileBytes` and was truncated.
   */
  truncated: boolean;
};

/**
 * Walks a gzipped tar archive leniently, handing each entry header to `onEntry`.
 */
async function walkGzipTarStream(
  gzip: ReadableStream<Uint8Array>,
  options: TarStreamOptions,
  onEntry: (header: TarEntryHeader, tar: TarReader) => Promise<boolean>,
): Promise<void> {
  const maxBytes = options.maxBytes ?? MAX_UNPACKED_TARBALL_BYTES;
  const maxEntries = options.maxEntries ?? MAX_TAR_ENTRIES;
  assertDecompressionLimit(maxBytes);
  assertDecompressionLimit(maxEntries);
  await withTarReader(gzip, maxBytes, options.signal, (tar) =>
    walkTar(tar, { strict: false, maxEntries, onEntry: (header) => onEntry(header, tar) }),
  );
}

/**
 * Turns a header into a listed entry, or null for anything but a file or directory inside the
 * package.
 */
function listedEntry(header: TarEntryHeader): TarEntry | null {
  const { type, path, size, mode } = header;
  return type === null || path.length === 0 || !isSafeTarPath(path)
    ? null
    : { path, type, size, mode };
}

/**
 * Lists the regular files and directories in a gzipped tar stream without buffering the expanded
 * archive in memory. The list ends at the first header that cannot be followed, or at the entry
 * limit.
 */
export async function listGzipTarEntriesFromStream(
  gzip: ReadableStream<Uint8Array>,
  options: TarStreamOptions = {},
): Promise<Array<TarEntry>> {
  const entries: Array<TarEntry> = [];
  await walkGzipTarStream(gzip, options, async (header, tar) => {
    const isComplete = await tar.consume(header.size);
    const entry = listedEntry(header);
    if (isComplete && entry !== null) {
      entries.push(entry);
    }

    return isComplete;
  });
  return entries;
}

/**
 * Streams a single regular file from a gzipped tar stream without buffering the expanded archive.
 *
 * The last file at `targetPath` wins, as it does when npm unpacks the archive. Retained bytes are
 * capped at `options.maxFileBytes` when provided.
 */
export async function readGzipTarEntryFromStream(
  gzip: ReadableStream<Uint8Array>,
  targetPath: string,
  options: TarEntryReadOptions = {},
): Promise<StreamedTarFile | null> {
  if (options.maxFileBytes !== undefined) {
    assertDecompressionLimit(options.maxFileBytes);
  }

  if (targetPath.length === 0 || !isSafeTarPath(targetPath)) {
    await gzip.cancel().catch(() => undefined);
    return null;
  }

  let matched: StreamedTarFile | null = null;
  await walkGzipTarStream(gzip, options, async (header, tar) => {
    const { size } = header;
    const entry = listedEntry(header);
    if (entry?.type !== 'file' || entry.path !== targetPath || size > tar.remainingBudget) {
      return tar.consume(size);
    }

    const bytes = new Uint8Array(Math.min(size, options.maxFileBytes ?? size));
    const isComplete = (await tar.readInto(bytes)) && (await tar.consume(size - bytes.byteLength));
    if (isComplete) {
      matched = { entry, bytes, truncated: size > bytes.byteLength };
    }

    return isComplete;
  });
  return matched;
}
