import type { TarReader } from './reader.ts';
import type { TarEntryHeader } from './walk.ts';

import { isSafeTarPath, README_FILE_PATTERN } from './header.ts';
import { MAX_TAR_ENTRIES, stripTrailingCodeUnit } from './path.ts';
import { assertDecompressionLimit, withTarReader } from './reader.ts';
import { walkTar } from './walk.ts';

/**
 * The publish metadata selected from a readable gzip archive.
 */
export type TarballInspection = {
  /**
   * Whether a regular file named binding.gyp occurs at the package root.
   */
  hasBindingGyp: boolean;

  /**
   * Text of the package.json at the package root, or null when there is none or it is larger than
   * {@link MAX_PACKAGE_JSON_BYTES}.
   */
  packageJson: string | null;

  /**
   * First regular README at the package root, with its original filename.
   */
  readme: { filename: string; content: string } | null;
};

/**
 * Budgets for inspecting a gzip archive and retaining README content.
 */
export type TarballInspectionLimits = {
  /**
   * Reject an archive that is incomplete, repeats a path, or that tar readers could unpack
   * differently. Publications are always inspected strictly.
   */
  strict?: boolean;

  /**
   * Maximum expanded bytes, including tar headers, padding, and trailing data.
   */
  maxBytes: number;

  /**
   * Maximum UTF-8 bytes of the returned README text.
   */
  maxReadmeBytes: number;

  /**
   * Maximum number of tar entries accepted. Defaults to {@link MAX_TAR_ENTRIES}.
   */
  maxEntries?: number;
};

/**
 * Largest package.json read from an archive, in bytes (1 MiB).
 */
const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;

/**
 * Entry paths seen by a strict inspection, used to reject duplicates and collisions.
 */
type StrictPaths = {
  /**
   * Path of every entry.
   */
  readonly entries: Set<string>;

  /**
   * Parent directories implied by those paths.
   */
  readonly parents: Set<string>;

  /**
   * Paths of entries that cannot contain others.
   */
  readonly nonDirectories: Set<string>;
};

/**
 * Maximum UTF-8 bytes emitted when decoding a single invalid input byte.
 */
const MAX_REPLACEMENT_BYTES = 3;

/**
 * Unicode replacement character (U+FFFD) stripped from truncated UTF-8 README boundaries.
 */
const REPLACEMENT_CHARACTER_CODE = 0xff_fd;

/**
 * Retains at most the configured UTF-8 budget of decoded README text.
 */
class ReadmeText {
  /**
   * Retained UTF-8 bytes, capped at the configured README budget.
   */
  private readonly bytes: Uint8Array;

  /**
   * Encodes decoded text while keeping the byte buffer within budget.
   */
  private readonly encoder = new TextEncoder();

  /**
   * Number of bytes written to the buffer.
   */
  private offset = 0;

  /**
   * Whether decoded text extended beyond the retained byte budget.
   */
  private truncated = false;

  constructor(rawSize: number, maxBytes: number) {
    this.bytes = new Uint8Array(Math.min(rawSize * MAX_REPLACEMENT_BYTES, maxBytes));
  }

  /**
   * Retains the longest complete UTF-8 prefix that fits in the remaining space.
   */
  write(text: string): void {
    if (this.truncated) {
      return;
    }

    const { read, written } = this.encoder.encodeInto(text, this.bytes.subarray(this.offset));
    this.offset += written;
    this.truncated = read < text.length;
  }

  /**
   * Returns the README text with the byte-array reader's truncation behavior.
   */
  finish(): string {
    const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: !this.truncated });
    const text = decoder.decode(this.bytes.subarray(0, this.offset));
    return this.truncated ? stripTrailingCodeUnit(text, REPLACEMENT_CHARACTER_CODE) : text;
  }
}

/**
 * Decodes a tar body incrementally, including replacement characters at EOF.
 */
async function consumeTarText(
  tar: TarReader,
  size: number,
  accept: (text: string) => void,
): Promise<boolean> {
  const decoder = new TextDecoder();
  const complete = await tar.consume(size, (piece) =>
    accept(decoder.decode(piece, { stream: true })),
  );
  if (complete) {
    accept(decoder.decode());
  }

  return complete;
}

/**
 * Records a normalized entry path in strict mode and returns false on duplicate paths or
 * file/directory path collisions.
 */
function recordStrictPath(
  paths: StrictPaths,
  path: string,
  entryType: 'file' | 'directory' | null,
): boolean {
  if (paths.entries.has(path)) {
    return false;
  }

  const isDirectory = entryType === 'directory';
  if (!isDirectory && paths.parents.has(path)) {
    return false;
  }

  for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) {
    const parent = path.slice(0, slash);
    if (paths.nonDirectories.has(parent)) {
      return false;
    }

    paths.parents.add(parent);
  }

  paths.entries.add(path);
  if (!isDirectory) {
    paths.nonDirectories.add(path);
  }

  return true;
}

/**
 * Records a strict entry's path and returns false when the entry cannot be part of a package.
 */
function acceptStrictEntry(paths: StrictPaths, header: TarEntryHeader): boolean {
  if (header.path.length === 0) {
    return header.type !== 'file';
  }

  return isSafeTarPath(header.path) && recordStrictPath(paths, header.path, header.type);
}

/**
 * Reads an entry's body and records what a publication needs from it, once all its bytes exist.
 */
async function inspectEntry(
  tar: TarReader,
  header: TarEntryHeader,
  maxReadmeBytes: number,
  result: TarballInspection,
): Promise<boolean> {
  const { path, size } = header;
  if (header.type !== 'file' || !isSafeTarPath(path) || size > tar.remainingBudget) {
    return tar.consume(size);
  }

  if (result.readme === null && README_FILE_PATTERN.test(path)) {
    const content = new ReadmeText(size, maxReadmeBytes);
    const isComplete = await consumeTarText(tar, size, (text) => content.write(text));
    if (isComplete) {
      result.readme = { filename: path, content: content.finish() };
    }

    return isComplete;
  }

  if (path === 'package.json' && size <= MAX_PACKAGE_JSON_BYTES) {
    const pieces: Array<string> = [];
    const isComplete = await consumeTarText(tar, size, (text) => {
      pieces.push(text);
    });
    result.packageJson = isComplete ? pieces.join('') : null;
    return isComplete;
  }

  const isComplete = await tar.consume(size);
  if (isComplete && path === 'binding.gyp') {
    result.hasBindingGyp = true;
  }

  return isComplete;
}

/**
 * Extracts metadata without retaining the expanded archive. Strict readers validate every entry.
 * All readers consume the remaining gzip bytes to enforce the expanded-size budget.
 */
export async function inspectGzipTarball(
  gzip: ReadableStream<Uint8Array>,
  limits: TarballInspectionLimits,
  signal?: AbortSignal,
): Promise<TarballInspection> {
  const { maxBytes, maxReadmeBytes, maxEntries = MAX_TAR_ENTRIES, strict = false } = limits;
  assertDecompressionLimit(maxBytes);
  assertDecompressionLimit(maxReadmeBytes);
  assertDecompressionLimit(maxEntries);
  const result: TarballInspection = { hasBindingGyp: false, packageJson: null, readme: null };
  const paths: StrictPaths = {
    entries: new Set(),
    parents: new Set(),
    nonDirectories: new Set(),
  };
  let hasFile = false;
  await withTarReader(gzip, maxBytes, signal, async (tar) => {
    await walkTar(tar, {
      strict,
      maxEntries,
      onEntry: async (header) => {
        hasFile ||= header.type === 'file';
        return (
          (!strict || acceptStrictEntry(paths, header)) &&
          inspectEntry(tar, header, maxReadmeBytes, result)
        );
      },
    });
    if (strict && !hasFile) {
      throw new TypeError('tar archive has no files');
    }
  });
  return result;
}

/**
 * UTF-8 text MIME types served for browsed package files.
 */
const PACKAGE_FILE_TEXT_TYPES = new Map<string, string>([
  ['js', 'text/javascript'],
  ['mjs', 'text/javascript'],
  ['cjs', 'text/javascript'],
  ['ts', 'text/plain'],
  ['mts', 'text/plain'],
  ['cts', 'text/plain'],
  ['json', 'application/json'],
  ['md', 'text/markdown'],
  ['markdown', 'text/markdown'],
  ['txt', 'text/plain'],
  ['css', 'text/css'],
  ['map', 'application/json'],
  ['yml', 'text/yaml'],
  ['yaml', 'text/yaml'],
]);

/**
 * Content type for a browsed package file. Callers should serve it with `X-Content-Type-Options:
 * nosniff` so package files never render as HTML.
 */
export function packageFileContentType(path: string): string {
  const extension = path.split('.').at(-1)?.toLowerCase() ?? '';
  const type = PACKAGE_FILE_TEXT_TYPES.get(extension);
  return type === undefined ? 'application/octet-stream' : `${type}; charset=utf-8`;
}
