/**
 * Maximum byte length accepted for a GNU (`L`) or PAX (`x` / `g`) extension header body (16 KiB).
 */
export const MAX_TAR_EXTENSION_HEADER_BYTES = 16 * 1024;

/**
 * Maximum length accepted for a tar entry path, in UTF-16 code units.
 */
export const MAX_TAR_PATH_LENGTH = 4096;

/**
 * Default maximum number of regular/directory entries accepted from one tar archive.
 */
export const MAX_TAR_ENTRIES = 10_000;

/**
 * Extra header budget beyond two headers per entry to cover global PAX headers and metadata.
 */
const EXTRA_TAR_HEADER_BUDGET = 16;

/**
 * Matches the first NUL in a tar text field and the rest of its line, which npm drops.
 */
const NUL_SUFFIX_PATTERN = /\0.*/;

/**
 * Matches one PAX record without its newline, as `<length> <keyword>=<value>`.
 */
const PAX_RECORD_PATTERN = /^([1-9]\d*) ([^=]+)=(.*)$/s;

/**
 * Matches a PAX `size` value written as a plain decimal number.
 */
const PAX_SIZE_PATTERN = /^\d+$/;

/**
 * Prefix of the PAX keywords with which GNU tar renames and resizes sparse files.
 */
const GNU_SPARSE_PREFIX = 'GNU.sparse.';

/**
 * Shared stateless UTF-8 decoder. It keeps a leading byte order mark, as npm does, because the mark
 * is part of the file name.
 */
const UTF8_DECODER = new TextDecoder('utf-8', { ignoreBOM: true });

/**
 * Encoder used to measure PAX records in bytes.
 */
const UTF8_ENCODER = new TextEncoder();

/**
 * Decodes a NUL-terminated tar text field the way npm does.
 */
export function decodeTarText(bytes: Uint8Array): string {
  return UTF8_DECODER.decode(bytes).replace(NUL_SUFFIX_PATTERN, '');
}

/**
 * Whether every tar reader ends a text field at the same place. Npm drops only the first line after
 * a NUL, so a line break behind the NUL adds text that other readers never see.
 */
export function isUndisputedTarText(bytes: Uint8Array): boolean {
  const end = bytes.indexOf(0);
  return end === -1 || decodeTarText(bytes) === UTF8_DECODER.decode(bytes.subarray(0, end));
}

/**
 * Maximum total tar header blocks (including extension headers) permitted for `maxEntries`.
 */
export function maxTarHeaders(maxEntries: number): number {
  return maxEntries * 2 + EXTRA_TAR_HEADER_BUDGET;
}

/**
 * Returns true when every byte in a 512-byte tar block is zero.
 */
export function isZeroBlock(block: Uint8Array): boolean {
  for (let index = 0; index < block.byteLength; index += 1) {
    if (block[index] !== 0) {
      return false;
    }
  }

  return true;
}

/**
 * Strips all trailing UTF-16 code units matching `code` in linear time.
 */
export function stripTrailingCodeUnit(value: string, code: number): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === code) {
    end -= 1;
  }

  return end === value.length ? value : value.slice(0, end);
}

/**
 * Canonicalizes a tar path by collapsing repeated slashes and removing `.` segments before
 * stripping npm's single top-level wrapper directory (such as `package/`).
 *
 * Paths containing any `..` segment keep their canonical segments without dropping the first
 * segment so callers can reject traversal unconditionally. A directory with a single segment is the
 * wrapper itself, with or without a trailing slash.
 */
export function normalizeTarPath(rawPath: string, isDirectory: boolean): string {
  const segments = rawPath.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.includes('..')) {
    return segments.join('/');
  }

  const [first = ''] = segments;
  if (segments.length > 1) {
    return segments.slice(1).join('/');
  }

  const hasTrailingSlash = rawPath.lastIndexOf('/') > rawPath.lastIndexOf(first);
  return isDirectory || hasTrailingSlash ? '' : first;
}

/**
 * Returns true when `path` contains a `..` segment.
 */
export function hasTraversalSegment(path: string): boolean {
  return path.split('/').includes('..');
}

/**
 * Whether a link at `rawPath` points at something in the same package. A symbolic link starts from
 * its own directory, and a hard link from the root of the archive.
 */
export function staysInPackage(rawPath: string, target: string, isSymbolic: boolean): boolean {
  if (target.startsWith('/')) {
    return false;
  }

  const parents = isSymbolic ? rawPath.split('/').slice(0, -1) : [];
  const resolved: Array<string> = [];
  for (const segment of [...parents, ...target.split('/')]) {
    if (segment === '..') {
      // The first segment is the wrapper directory, which a target may name but not leave.
      if (resolved.length <= 1) {
        return false;
      }

      resolved.pop();
    } else if (segment !== '' && segment !== '.') {
      resolved.push(segment);
    }
  }

  const wrapper = rawPath.split('/').find((segment) => segment !== '' && segment !== '.');
  return resolved[0] === wrapper;
}

/**
 * The PAX fields that change which bytes belong to which file, or where a link points.
 */
export type PaxFields = {
  /**
   * Link target from the last `linkpath` record or long link name header.
   */
  linkPath?: string;

  /**
   * Value of the last `path` record.
   */
  path?: string;

  /**
   * Value of the last `size` record, in bytes.
   */
  size?: number;
};

/**
 * PAX fields, and whether every tar reader would find the same ones.
 */
type ParsedPaxFields = {
  /**
   * Fields found by npm's reading of the records.
   */
  readonly fields: PaxFields;

  /**
   * False when records are misframed or hold a value that readers interpret differently.
   */
  readonly unambiguous: boolean;
};

/**
 * Parses a PAX extended header body.
 *
 * POSIX frames records by their byte length, but npm splits the body at newlines and drops every
 * line whose length does not match. A value with a newline can therefore hide a record from one of
 * them. This follows npm and reports such a body as ambiguous.
 */
export function parsePaxFields(content: Uint8Array): ParsedPaxFields {
  const fields: PaxFields = {};
  if (content.byteLength === 0) {
    return { fields, unambiguous: true };
  }

  // Npm also reads a last record that lacks its newline.
  const lines = UTF8_DECODER.decode(content).split('\n');
  let unambiguous = lines.at(-1) === '';
  if (unambiguous) {
    lines.pop();
  }

  for (const line of lines) {
    const [, length, keyword = '', value = ''] = PAX_RECORD_PATTERN.exec(line) ?? [];
    if (Number(length) !== UTF8_ENCODER.encode(line).byteLength + 1) {
      unambiguous = false;
      continue;
    }

    if (!applyPaxRecord(fields, keyword, value)) {
      unambiguous = false;
    }
  }

  return { fields, unambiguous };
}

/**
 * Stores one PAX record and returns false when readers may disagree about it.
 */
function applyPaxRecord(fields: PaxFields, keyword: string, value: string): boolean {
  if (keyword === 'path') {
    fields.path = value.replace(NUL_SUFFIX_PATTERN, '');
    return value.length > 0 && !value.includes('\0');
  }

  if (keyword === 'linkpath') {
    fields.linkPath = value;
    return value.length > 0 && !value.includes('\0');
  }

  if (keyword === 'size') {
    // Npm converts the value with JavaScript's number rules, which accept more than digits.
    const size = Number(value);
    if (!Number.isSafeInteger(size) || size < 0) {
      return false;
    }

    fields.size = size;
    return PAX_SIZE_PATTERN.test(value);
  }

  return !keyword.startsWith(GNU_SPARSE_PREFIX);
}
