import { gzipSync } from 'node:zlib';

/**
 * Size of one tar block; headers and file contents are padded to whole blocks.
 */
const TAR_BLOCK_BYTES = 512;

/**
 * Two empty blocks that end a tar archive.
 */
const TAR_END_OF_ARCHIVE_BYTES = 1024;

/**
 * Byte offset of the gzip header field that names the operating system.
 */
const GZIP_OS_OFFSET = 9;

/**
 * Operating system written to every archive: macOS, where `fixtures/*.json` were recorded.
 */
const GZIP_OS = 0x13;

/**
 * Byte offset of the file name field in a ustar header.
 */
const TAR_NAME_OFFSET = 0;

/**
 * Byte offset of the file mode field in a ustar header.
 */
const TAR_MODE_OFFSET = 100;

/**
 * Byte offset of the owner id field in a ustar header.
 */
const TAR_UID_OFFSET = 108;

/**
 * Byte offset of the group id field in a ustar header.
 */
const TAR_GID_OFFSET = 116;

/**
 * Byte offset of the file size field in a ustar header.
 */
const TAR_SIZE_OFFSET = 124;

/**
 * Byte offset of the modification time field in a ustar header.
 */
const TAR_MTIME_OFFSET = 136;

/**
 * Byte offset of the checksum field in a ustar header.
 */
const TAR_CHECKSUM_OFFSET = 148;

/**
 * Byte offset of the type flag field in a ustar header.
 */
const TAR_TYPEFLAG_OFFSET = 156;

/**
 * Byte offset of the `ustar` magic in a ustar header.
 */
const TAR_MAGIC_OFFSET = 257;

/**
 * Byte offset of the ustar version field in a ustar header.
 */
const TAR_VERSION_OFFSET = 263;

/**
 * Octal digits in the file size field of a ustar header.
 */
const TAR_SIZE_FIELD_DIGITS = 11;

/**
 * Octal digits in the checksum field of a ustar header.
 */
const TAR_CHECKSUM_FIELD_DIGITS = 6;

/**
 * Builds the ustar header of one regular file, with its checksum.
 */
function tarHeader(path: string, size: number): Uint8Array {
  const header = new Uint8Array(TAR_BLOCK_BYTES);
  /**
   * Writes ASCII text into the header at an offset.
   */
  const write = (value: string, offset: number) =>
    header.set(new TextEncoder().encode(value), offset);
  write(`package/${path}`, TAR_NAME_OFFSET);
  write('0000644\0', TAR_MODE_OFFSET);
  write('0000000\0', TAR_UID_OFFSET);
  write('0000000\0', TAR_GID_OFFSET);
  write(`${size.toString(8).padStart(TAR_SIZE_FIELD_DIGITS, '0')}\0`, TAR_SIZE_OFFSET);
  write('00000000000\0', TAR_MTIME_OFFSET);
  write('        ', TAR_CHECKSUM_OFFSET);
  write('0', TAR_TYPEFLAG_OFFSET);
  write('ustar\0', TAR_MAGIC_OFFSET);
  write('00', TAR_VERSION_OFFSET);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  write(`${checksum.toString(8).padStart(TAR_CHECKSUM_FIELD_DIGITS, '0')}\0 `, TAR_CHECKSUM_OFFSET);
  return header;
}

/**
 * Builds a gzipped npm tarball (`package/` prefix) from file contents.
 *
 * Zlib records the operating system it runs on. The recorded digests and ETags cover the whole
 * file, so that byte is fixed to give every platform the same archive.
 */
export function fixtureArchive(
  files: Record<string, string>,
  level?: number,
): Uint8Array<ArrayBuffer> {
  const blocks: Array<Uint8Array> = [];
  for (const [path, content] of Object.entries(files)) {
    const data = new TextEncoder().encode(content);
    const padding = (TAR_BLOCK_BYTES - (data.byteLength % TAR_BLOCK_BYTES)) % TAR_BLOCK_BYTES;
    blocks.push(tarHeader(path, data.byteLength), data, new Uint8Array(padding));
  }

  blocks.push(new Uint8Array(TAR_END_OF_ARCHIVE_BYTES));
  const tar = new Uint8Array(blocks.reduce((size, block) => size + block.byteLength, 0));
  let offset = 0;
  for (const block of blocks) {
    tar.set(block, offset);
    offset += block.byteLength;
  }

  const archive = new Uint8Array(gzipSync(tar, level === undefined ? {} : { level }));
  archive[GZIP_OS_OFFSET] = GZIP_OS;
  return archive;
}

/**
 * An installable npm package for route and storage tests: its package.json, then the given files.
 */
export function packageArchive(name: string, version: string, files: Record<string, string> = {}) {
  return fixtureArchive({ 'package.json': JSON.stringify({ name, version }), ...files });
}
