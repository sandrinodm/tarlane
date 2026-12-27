import type { PaxFields } from './path.ts';

import {
  decodeTarText,
  hasTraversalSegment,
  isUndisputedTarText,
  MAX_TAR_PATH_LENGTH,
  normalizeTarPath,
  parsePaxFields,
  staysInPackage,
} from './path.ts';

/**
 * One regular file or directory inside an npm tarball.
 */
export type TarEntry = {
  /**
   * Path relative to the package root, without npm's `package/` wrapper.
   */
  path: string;

  /**
   * Entry kind; links and special files are skipped.
   */
  type: 'file' | 'directory';

  /**
   * Content size in bytes.
   */
  size: number;

  /**
   * POSIX permission bits.
   */
  mode: number;
};

/**
 * Size of a tar header block. Every header and every padded content run is a multiple of it.
 */
export const TAR_BLOCK_BYTES = 512;

/**
 * Byte offset of the file name field in a tar header.
 */
const TAR_NAME_OFFSET = 0;

/**
 * Length of the file name field in a tar header, in bytes.
 */
const TAR_NAME_LENGTH = 100;

/**
 * Byte offset of the permission bits field in a tar header.
 */
const TAR_MODE_OFFSET = 100;

/**
 * Length of the permission bits field in a tar header, in bytes.
 */
const TAR_MODE_LENGTH = 8;

/**
 * Byte offset of the octal content size field in a tar header.
 */
const TAR_SIZE_OFFSET = 124;

/**
 * Length of the octal content size field in a tar header, in bytes.
 */
const TAR_SIZE_LENGTH = 12;

/**
 * Byte offset of the type flag, which says whether a header describes a file, a directory or an
 * extension record.
 */
const TAR_TYPEFLAG_OFFSET = 156;

/**
 * Byte offset of the ustar prefix field, which holds the leading part of a long path.
 */
const TAR_PREFIX_OFFSET = 345;

/**
 * Length of the ustar prefix field, in bytes.
 */
const TAR_PREFIX_LENGTH = 155;

/**
 * Longest ustar prefix when the header also holds access and change times, in bytes.
 */
const TAR_SHORT_PREFIX_LENGTH = 130;

/**
 * Byte offset of the checksum field in a tar header.
 */
const TAR_CHECKSUM_OFFSET = 148;

/**
 * Length of the checksum field in a tar header, in bytes.
 */
const TAR_CHECKSUM_LENGTH = 8;

/**
 * Byte offset of the link target field in a tar header.
 */
const TAR_LINK_NAME_OFFSET = 157;

/**
 * Length of the link target field in a tar header, in bytes.
 */
const TAR_LINK_NAME_LENGTH = 100;

/**
 * Byte offset of the ustar magic and version in a tar header.
 */
const TAR_MAGIC_OFFSET = 257;

/**
 * Magic and version that announce a ustar prefix field.
 */
const USTAR_MAGIC = 'ustar\u000000';

/**
 * Permission bits for a file whose header has no usable mode field (rw-r--r--).
 */
const DEFAULT_TAR_MODE = 0o644;

/**
 * ASCII digit `0`.
 */
const ASCII_ZERO = 48;

/**
 * ASCII digit `7`.
 */
const ASCII_SEVEN = 55;

/**
 * ASCII space, which stands in for the checksum bytes when a checksum is computed.
 */
const ASCII_SPACE = 32;

/**
 * Matches the README file names npm shows on a package page, compared case-insensitively.
 */
export const README_FILE_PATTERN = /^readme(?:\.(?:md|markdown|txt))?$/i;

/**
 * Default expanded-size budget for unpacking a package tarball, in bytes (50 MiB).
 */
export const MAX_UNPACKED_TARBALL_BYTES = 50 * 1024 * 1024;

/**
 * Typeflags of file system entries, to which preceding extension headers apply. An old archive
 * marks a file with NUL, which decodes to an empty string.
 */
const FILE_SYSTEM_TYPEFLAGS: ReadonlySet<string> = new Set([
  '',
  '0',
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  'D',
]);

/**
 * Typeflags of extension headers. `x` and the older `X` hold PAX records for the next entry, `g`
 * holds PAX records for all later entries, `L` and the older `N` hold a long name, and `K` holds a
 * long link target.
 */
const EXTENSION_TYPEFLAGS: ReadonlySet<string> = new Set(['x', 'X', 'g', 'L', 'N', 'K']);

/**
 * Typeflags that all tar readers treat alike. The others are obsolete or vendor-specific.
 */
const COMMON_TYPEFLAGS: ReadonlySet<string> = new Set([
  '',
  '0',
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  'x',
  'g',
  'L',
  'K',
]);

/**
 * Typeflags of hard and symbolic links, which must name a target.
 */
const LINK_TYPEFLAGS: ReadonlySet<string> = new Set(['1', '2']);

/**
 * Typeflag of a symbolic link.
 */
const SYMBOLIC_LINK_TYPEFLAG = '2';

/**
 * Typeflags of character devices, block devices and FIFOs, which no package can contain.
 */
const DEVICE_TYPEFLAGS: ReadonlySet<string> = new Set(['3', '4', '6']);

/**
 * Typeflags of PAX headers, whose link target field npm does not check.
 */
const PAX_TYPEFLAGS: ReadonlySet<string> = new Set(['x', 'g']);

/**
 * Extension fields carried from one tar header to later ones.
 */
export type TarExtensions = {
  /**
   * Fields for the next entry, from `x`, `X`, `L`, `N` and `K` headers.
   */
  pending: PaxFields;

  /**
   * Fields for all later entries, from `g` headers.
   */
  global: PaxFields;
};

/**
 * Starts an archive, or describes a header to which no extensions apply.
 */
export function emptyTarExtensions(): TarExtensions {
  return { pending: {}, global: {} };
}

/**
 * What one tar header block describes.
 */
export type TarHeader =
  | {
      /**
       * The size field cannot be read, so the next header cannot be found.
       */
      readonly kind: 'unreadable';
    }
  | {
      /**
       * Npm warns about this header and continues with the block right after it.
       */
      readonly kind: 'ignored';
    }
  | {
      /**
       * The body holds metadata about later entries.
       */
      readonly kind: 'extension';

      /**
       * Which kind of extension the body holds.
       */
      readonly typeflag: string;

      /**
       * Body size in bytes.
       */
      readonly size: number;

      /**
       * Whether all tar readers interpret this header alike.
       */
      readonly unambiguous: boolean;
    }
  | {
      /**
       * A file, a directory, or something a package page does not show.
       */
      readonly kind: 'entry';

      /**
       * Entry kind, or null for links, devices and vendor-specific entries.
       */
      readonly type: TarEntry['type'] | null;

      /**
       * Path relative to the package root. Empty for the wrapper directory.
       */
      readonly path: string;

      /**
       * Permission bits.
       */
      readonly mode: number;

      /**
       * Body size in bytes.
       */
      readonly size: number;

      /**
       * Whether all tar readers interpret this header alike.
       */
      readonly unambiguous: boolean;

      /**
       * Whether the entry may be part of a package: not a device, nor a link that leaves it.
       */
      readonly allowed: boolean;
    };

/**
 * Interprets one tar header block the way npm does when it installs a package.
 *
 * Extension fields apply only to file system entries, a PAX `size` replaces the size in the header,
 * and a directory has no body. `unambiguous` is false when another reader could find different
 * entries in the archive, which would let a tarball hide files from the registry.
 */
export function readTarHeader(block: Uint8Array, extensions: TarExtensions): TarHeader {
  const typeflag = tarText(block, TAR_TYPEFLAG_OFFSET, 1);
  const { pending, global } = FILE_SYSTEM_TYPEFLAGS.has(typeflag)
    ? extensions
    : emptyTarExtensions();
  const name = pending.path ?? tarText(block, TAR_NAME_OFFSET, TAR_NAME_LENGTH);
  const rawPath = pending.path ?? withPrefix(block, name);
  if (!hasValidChecksum(block) || rawPath.length === 0 || !hasValidLinkName(block, typeflag)) {
    return { kind: 'ignored' };
  }

  const declaredSize = tarOctal(block, TAR_SIZE_OFFSET, TAR_SIZE_LENGTH);
  if (declaredSize === null) {
    return { kind: 'unreadable' };
  }

  if (EXTENSION_TYPEFLAGS.has(typeflag)) {
    const unambiguous = COMMON_TYPEFLAGS.has(typeflag);
    return { kind: 'extension', typeflag, size: declaredSize, unambiguous };
  }

  const type = tarEntryType(typeflag, name);
  const paxSize = pending.size ?? global.size;
  const isDirectory = type === 'directory';
  return {
    kind: 'entry',
    type,
    path: normalizeTarPath(rawPath, isDirectory),
    mode: tarOctal(block, TAR_MODE_OFFSET, TAR_MODE_LENGTH) ?? DEFAULT_TAR_MODE,
    size: isDirectory ? 0 : (paxSize ?? declaredSize),
    unambiguous: isCommonHeader(block, typeflag) && hasUndisputedSize(type, declaredSize, paxSize),
    allowed: isAllowedEntry(block, typeflag, rawPath, { ...global, ...pending }.linkPath),
  };
}

/**
 * Whether a package may contain the entry. Npm skips devices and links when it unpacks a package,
 * but other tools create them, also outside the package.
 */
function isAllowedEntry(
  block: Uint8Array,
  typeflag: string,
  rawPath: string,
  longLinkPath: string | undefined,
): boolean {
  if (DEVICE_TYPEFLAGS.has(typeflag)) {
    return false;
  }

  if (!LINK_TYPEFLAGS.has(typeflag)) {
    return true;
  }

  const target = longLinkPath ?? tarText(block, TAR_LINK_NAME_OFFSET, TAR_LINK_NAME_LENGTH);
  return staysInPackage(rawPath, target, typeflag === SYMBOLIC_LINK_TYPEFLAG);
}

/**
 * Whether all tar readers know the entry type, and find the same name, prefix and link target in
 * the header itself.
 */
function isCommonHeader(block: Uint8Array, typeflag: string): boolean {
  const fields = [
    [TAR_NAME_OFFSET, TAR_NAME_LENGTH],
    [TAR_LINK_NAME_OFFSET, TAR_LINK_NAME_LENGTH],
    // Other header formats store numbers in the prefix field.
    [TAR_PREFIX_OFFSET, hasUstarMagic(block) ? TAR_PREFIX_LENGTH : 0],
  ] as const;
  return (
    COMMON_TYPEFLAGS.has(typeflag) &&
    fields.every(([offset, length]) => isUndisputedTarText(block.subarray(offset, offset + length)))
  );
}

/**
 * Whether a header has the ustar magic, and so a prefix field.
 */
function hasUstarMagic(block: Uint8Array): boolean {
  const magic = block.subarray(TAR_MAGIC_OFFSET, TAR_MAGIC_OFFSET + USTAR_MAGIC.length);
  return magic.every((byte, index) => byte === USTAR_MAGIC.charCodeAt(index));
}

/**
 * Whether all tar readers find the next header at the same place. A PAX size must repeat the one in
 * the header, and only a file may have a body.
 */
function hasUndisputedSize(
  type: TarEntry['type'] | null,
  declaredSize: number,
  paxSize: number | undefined,
): boolean {
  const isRepeated = paxSize === undefined || paxSize === declaredSize;
  return isRepeated && (type === 'file' || declaredSize === 0);
}

/**
 * Whether an entry path can name something inside the package.
 */
export function isSafeTarPath(path: string): boolean {
  return path.length <= MAX_TAR_PATH_LENGTH && !path.includes('\0') && !hasTraversalSegment(path);
}

/**
 * Applies the body of an extension header to `extensions`.
 *
 * Returns `invalid` when a path is too long to keep, and `ambiguous` when tar readers disagree
 * about the body. Npm ignores global paths while other readers apply them, so those are ambiguous
 * too.
 */
export function applyTarExtension(
  typeflag: string,
  content: Uint8Array,
  extensions: TarExtensions,
): 'applied' | 'ambiguous' | 'invalid' {
  if (typeflag === 'K') {
    extensions.pending = { ...extensions.pending, linkPath: decodeTarText(content) };
    return isPaddedText(content) ? 'applied' : 'ambiguous';
  }

  if (typeflag === 'L' || typeflag === 'N') {
    const path = decodeTarText(content);
    if (path.length > MAX_TAR_PATH_LENGTH) {
      return 'invalid';
    }

    if (content.byteLength > 0) {
      extensions.pending = { ...extensions.pending, path };
    }

    return isPaddedText(content) ? 'applied' : 'ambiguous';
  }

  const { fields, unambiguous } = parsePaxFields(content);
  if (fields.path !== undefined && fields.path.length > MAX_TAR_PATH_LENGTH) {
    return 'invalid';
  }

  if (typeflag === 'g') {
    extensions.global = { ...extensions.global, ...fields };
    const changesEntries = Object.keys(fields).length > 0;
    return unambiguous && !changesEntries ? 'applied' : 'ambiguous';
  }

  extensions.pending = { ...extensions.pending, ...fields };
  return unambiguous ? 'applied' : 'ambiguous';
}

/**
 * Whether a long name has text, followed by nothing but NUL padding.
 */
function isPaddedText(content: Uint8Array): boolean {
  const end = content.indexOf(0);
  return end === -1
    ? content.byteLength > 0
    : end > 0 && content.subarray(end).every((byte) => byte === 0);
}

/**
 * Entry kind for a tar typeflag. Old archives mark a directory as a file whose name ends in a
 * slash. Links, devices and vendor-specific entries return null.
 */
function tarEntryType(typeflag: string, name: string): TarEntry['type'] | null {
  if (typeflag === '5') {
    return 'directory';
  }

  if (typeflag === '' || typeflag === '0') {
    return name.endsWith('/') ? 'directory' : 'file';
  }

  return typeflag === '7' ? 'file' : null;
}

/**
 * Puts the ustar prefix before a name. Other header formats store something else in that field.
 */
function withPrefix(block: Uint8Array, name: string): string {
  if (!hasUstarMagic(block)) {
    return name;
  }

  const isLong = block[TAR_PREFIX_OFFSET + TAR_SHORT_PREFIX_LENGTH] !== 0;
  const length = isLong ? TAR_PREFIX_LENGTH : TAR_SHORT_PREFIX_LENGTH;
  const prefix = tarText(block, TAR_PREFIX_OFFSET, length);
  return isLong || prefix.length > 0 ? `${prefix}/${name}` : name;
}

/**
 * Whether a link names a target and any other entry does not.
 */
function hasValidLinkName(block: Uint8Array, typeflag: string): boolean {
  const hasLinkName = tarText(block, TAR_LINK_NAME_OFFSET, TAR_LINK_NAME_LENGTH).length > 0;
  return PAX_TYPEFLAGS.has(typeflag) || hasLinkName === LINK_TYPEFLAGS.has(typeflag);
}

/**
 * Whether a header matches its checksum, which counts the checksum bytes themselves as spaces. Npm
 * reads on into the typeflag when no terminator separates two digits, so such a checksum never
 * matches.
 */
function hasValidChecksum(block: Uint8Array): boolean {
  const checksumEnd = TAR_CHECKSUM_OFFSET + TAR_CHECKSUM_LENGTH;
  let sum = 0;
  for (let index = 0; index < block.byteLength; index += 1) {
    const isChecksum = index >= TAR_CHECKSUM_OFFSET && index < checksumEnd;
    sum += isChecksum ? ASCII_SPACE : (block[index] ?? 0);
  }

  const runsOn = isOctalDigit(block[checksumEnd - 1]) && isOctalDigit(block[TAR_TYPEFLAG_OFFSET]);
  return !runsOn && sum === tarOctal(block, TAR_CHECKSUM_OFFSET, TAR_CHECKSUM_LENGTH);
}

/**
 * Whether a byte is an ASCII octal digit.
 */
function isOctalDigit(byte: number | undefined): boolean {
  return byte !== undefined && byte >= ASCII_ZERO && byte <= ASCII_SEVEN;
}

/**
 * Reads a NUL-terminated text field from a tar header block.
 */
function tarText(block: Uint8Array, offset: number, length: number): string {
  return decodeTarText(block.subarray(offset, offset + length));
}

/**
 * Returns true for ASCII whitespace bytes trimmed around octal tar header fields.
 */
function isAsciiWhitespace(byte: number): boolean {
  return byte === 32 || (byte >= 9 && byte <= 13);
}

/**
 * Finds the trimmed `[start, end)` byte range before the first NUL in a tar octal field.
 */
function octalFieldRange(block: Uint8Array, offset: number, length: number): [number, number] {
  const limit = Math.min(offset + length, block.byteLength);
  let end = offset;
  while (end < limit && block[end] !== 0) {
    end += 1;
  }

  let start = offset;
  while (start < end && isAsciiWhitespace(block[start] ?? 0)) {
    start += 1;
  }

  while (end > start && isAsciiWhitespace(block[end - 1] ?? 0)) {
    end -= 1;
  }

  return [start, end];
}

/**
 * Reads an octal number from a tar header field without allocating intermediate strings.
 */
function tarOctal(block: Uint8Array, offset: number, length: number): number | null {
  const [start, end] = octalFieldRange(block, offset, length);
  if (start >= end) {
    return null;
  }

  let parsed = 0;
  for (let index = start; index < end; index += 1) {
    const byte = block[index] ?? 0;
    if (!isOctalDigit(byte)) {
      return null;
    }

    parsed = parsed * 8 + (byte - ASCII_ZERO);
    if (!Number.isSafeInteger(parsed)) {
      return null;
    }
  }

  return parsed;
}
