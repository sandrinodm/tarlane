import { describe, expect, it } from 'vite-plus/test';

import { TarballTooLarge } from './errors.ts';
import { inspectGzipTarball, packageFileContentType } from './inspect.ts';
import { MAX_TAR_ENTRIES, MAX_TAR_EXTENSION_HEADER_BYTES, MAX_TAR_PATH_LENGTH } from './path.ts';
import { listGzipTarEntriesFromStream, readGzipTarEntryFromStream } from './stream.ts';

/**
 * Shared UTF-8 encoder for test tar fixtures.
 */
const ENCODER = new TextEncoder();

/**
 * Builds one 512-byte ustar header with a valid checksum, and optionally a ustar prefix or a link
 * target.
 */
function header(
  path: string,
  size: number,
  typeflag = '0',
  prefix = '',
  linkName = '',
): Uint8Array {
  const block = new Uint8Array(512);
  const write = (value: string, offset: number) => block.set(ENCODER.encode(value), offset);
  write(path.slice(0, 100), 0);
  write('0000644\0', 100);
  write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  block.fill(32, 148, 156);
  write(typeflag, 156);
  write(linkName, 157);
  write('ustar\0', 257);
  write('00', 263);
  if (prefix.length > 0) {
    write(prefix.slice(0, 155), 345);
  }

  let checksum = 0;
  for (let index = 0; index < block.byteLength; index += 1) {
    checksum += block[index] ?? 0;
  }

  write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148);
  return block;
}

/**
 * Builds a POSIX PAX record (`<length> <keyword>=<value>\n`) with exact UTF-8 byte length.
 */
function paxRecord(keyword: string, value: string): Uint8Array {
  const body = ENCODER.encode(` ${keyword}=${value}\n`);
  let total = body.byteLength + 1;
  while (total !== String(total).length + body.byteLength) {
    total = String(total).length + body.byteLength;
  }

  return concat([ENCODER.encode(String(total)), body]);
}

/**
 * Pads content to a 512-byte boundary.
 */
function padded(content: Uint8Array): Array<Uint8Array> {
  return [content, new Uint8Array((512 - (content.byteLength % 512)) % 512)];
}

/**
 * Concatenates byte arrays.
 */
function concat(parts: Array<Uint8Array>): Uint8Array {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }

  return out;
}

/**
 * The end marker of a tar archive.
 */
const END = new Uint8Array(1024);

/**
 * Builds a header with its padded body.
 */
function entry(path: string, body: Uint8Array, typeflag = '0'): Array<Uint8Array> {
  return [header(path, body.byteLength, typeflag), ...padded(body)];
}

/**
 * Lists the paths the file browser shows for an uncompressed archive.
 */
async function listPaths(tar: Uint8Array): Promise<Array<string>> {
  const entries = await listGzipTarEntriesFromStream(pieces(await gzipTar(tar)));
  return entries.map(({ path }) => path);
}

/**
 * Inspects an uncompressed archive the way a publication does.
 */
async function inspectStrictly(tar: Uint8Array) {
  return inspectGzipTarball(pieces(await gzipTar(tar)), strictLimits(tar.byteLength));
}

describe('listGzipTarEntriesFromStream', () => {
  it('strips the wrapper and reads PAX and GNU long paths', async () => {
    const deep = `${'deep/'.repeat(30)}file.js`;
    const tar = concat([
      header('package/', 0, '5'),
      ...entry('package/README.md', ENCODER.encode('# Hello')),
      ...entry('PaxHeader', paxRecord('path', `package/${deep}`), 'x'),
      ...entry('truncated', ENCODER.encode('pax')),
      ...entry('LongName', ENCODER.encode(`package/gnu/${deep}\0`), 'L'),
      ...entry('truncated', ENCODER.encode('long')),
      header('package/lib/', 0, '5'),
      header('package/binding.gyp', 0),
      END,
    ]);
    const compressed = await gzipTar(tar);
    await expect(
      listGzipTarEntriesFromStream(pieces(compressed), { maxBytes: tar.byteLength }),
    ).resolves.toEqual([
      { path: 'README.md', type: 'file', size: 7, mode: 0o644 },
      { path: deep, type: 'file', size: 3, mode: 0o644 },
      { path: `gnu/${deep}`, type: 'file', size: 4, mode: 0o644 },
      { path: 'lib', type: 'directory', size: 0, mode: 0o644 },
      { path: 'binding.gyp', type: 'file', size: 0, mode: 0o644 },
    ]);
    await expect(
      listGzipTarEntriesFromStream(pieces(compressed), { maxBytes: tar.byteLength - 1 }),
    ).rejects.toBeInstanceOf(TarballTooLarge);
  });

  it('ignores entries that escape the package root', async () => {
    const tar = concat([
      header('package/../../etc/passwd', 0),
      header('../binding.gyp', 0),
      header('package/sub/../binding.gyp', 0),
      END,
    ]);
    await expect(listPaths(tar)).resolves.toEqual([]);
  });

  it('strips a wrapper directory without a trailing slash', async () => {
    const tar = concat([header('package', 0, '5'), header('package/package', 0), END]);
    await expect(listPaths(tar)).resolves.toEqual(['package']);
    await expect(inspectStrictly(tar)).resolves.toEqual({
      hasBindingGyp: false,
      packageJson: null,
      readme: null,
    });
  });

  it('keeps whitespace in file names', async () => {
    const tar = concat([header('package/a.js', 0), header('package/a.js ', 0), END]);
    await expect(listPaths(tar)).resolves.toEqual(['a.js', 'a.js ']);
    await expect(inspectStrictly(tar)).resolves.toEqual({
      hasBindingGyp: false,
      packageJson: null,
      readme: null,
    });
  });

  it('caps extension header bytes and path length', async () => {
    const oversizedPax = new Uint8Array(MAX_TAR_EXTENSION_HEADER_BYTES + 1).fill(10);
    await expect(
      listPaths(
        concat([
          header('package/before.js', 0),
          ...entry('PaxHeader', oversizedPax, 'x'),
          header('package/after.js', 0),
          END,
        ]),
      ),
    ).resolves.toEqual(['before.js']);

    const longPath = `package/${'a'.repeat(MAX_TAR_PATH_LENGTH)}`;
    await expect(
      listPaths(
        concat([
          ...entry('LongName', ENCODER.encode(longPath), 'L'),
          header('placeholder', 0),
          header('package/after.js', 0),
          END,
        ]),
      ),
    ).resolves.toEqual([]);

    const slashRun = ENCODER.encode(`package/${'/'.repeat(4000)}a`);
    await expect(
      listPaths(concat([...entry('LongName', slashRun, 'L'), header('placeholder', 0), END])),
    ).resolves.toEqual(['a']);
  });

  it('stops once MAX_TAR_ENTRIES is exceeded', async () => {
    const fileHeader = header('package/file.js', 0);
    const count = MAX_TAR_ENTRIES + 5;
    const tar = new Uint8Array((count + 2) * 512);
    for (let index = 0; index < count; index += 1) {
      tar.set(fileHeader, index * 512);
    }

    await expect(listPaths(tar)).resolves.toHaveLength(MAX_TAR_ENTRIES);
  });

  it('cancels the source before it settles', async () => {
    let isCancelled = false;
    const compressed = await gzipTar(crypto.getRandomValues(new Uint8Array(60_000)));
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(compressed);
      },
      cancel() {
        isCancelled = true;
      },
    });
    await expect(listGzipTarEntriesFromStream(source, { maxBytes: 10 })).rejects.toBeInstanceOf(
      TarballTooLarge,
    );
    expect(isCancelled).toBe(true);
  });
});

/**
 * A `binding.gyp` header hidden where a naive reader expects the body of another entry.
 */
const HIDDEN_GYP = header('package/binding.gyp', 0);

describe('archives that tar readers could unpack differently', () => {
  // Npm installs a root binding.gyp from each of these, so the file browser must show it and a
  // publication must be rejected.
  it.each<Readonly<{ name: string; blocks: Array<Uint8Array> }>>([
    {
      name: 'a PAX size',
      blocks: [
        ...entry('PaxHeader', paxRecord('size', '0'), 'x'),
        ...entry('package/a.js', HIDDEN_GYP),
      ],
    },
    {
      name: 'a global PAX size',
      blocks: [
        ...entry('PaxGlobal', paxRecord('size', '0'), 'g'),
        ...entry('package/a.js', HIDDEN_GYP),
      ],
    },
    { name: 'a directory with a body', blocks: entry('package/dir', HIDDEN_GYP, '5') },
    { name: 'a file named like a directory', blocks: entry('package/dir/', HIDDEN_GYP) },
    {
      name: 'a symbolic link without a target',
      blocks: entry('package/link', HIDDEN_GYP, '2'),
    },
    {
      name: 'a file with a link target',
      blocks: [header('package/a.js', 512, '0', '', 'target'), HIDDEN_GYP],
    },
    { name: 'a contiguous file', blocks: [header('package/binding.gyp', 0, '7')] },
    {
      name: 'an old PAX header',
      blocks: [
        ...entry('PaxHeader', paxRecord('path', 'package/binding.gyp'), 'X'),
        header('package/a.js', 0),
      ],
    },
    {
      name: 'an old GNU long name',
      blocks: [
        ...entry('LongName', ENCODER.encode('package/binding.gyp\0'), 'N'),
        header('package/a.js', 0),
      ],
    },
    {
      name: 'a global PAX path',
      blocks: [...entry('PaxGlobal', paxRecord('path', 'package/a.js'), 'g'), HIDDEN_GYP],
    },
    {
      name: 'a PAX record inside another value',
      blocks: [
        ...entry('PaxHeader', paxRecord('comment', 'x\n28 path=package/binding.gyp'), 'x'),
        header('package/a.js', 0),
      ],
    },
  ])('shows and rejects $name', async ({ blocks }) => {
    const tar = concat([header('package/package.json', 0), ...blocks, END]);
    await expect(listPaths(tar)).resolves.toContain('binding.gyp');
    await expect(inspectStrictly(tar)).rejects.toThrow('invalid or incomplete tar archive');
  });

  it('ignores a prefix field that belongs to another header format', async () => {
    const block = header('package/binding.gyp', 0, '0', 'package/x');
    block.set(ENCODER.encode('ustar  \0'), 257);
    const checksum = block
      .fill(32, 148, 156)
      .reduce((sum, byte) => sum + byte, 0)
      .toString(8);
    block.set(ENCODER.encode(`${checksum.padStart(6, '0')}\0 `), 148);
    await expect(inspectStrictly(concat([block, END]))).resolves.toEqual({
      hasBindingGyp: true,
      packageJson: null,
      readme: null,
    });
  });

  it('rejects a publication with a stray zero block, which npm skips', async () => {
    const tar = concat([
      header('package/a.js', 0),
      new Uint8Array(512),
      header('package/binding.gyp', 0),
      END,
    ]);
    await expect(listPaths(tar)).resolves.toEqual(['a.js', 'binding.gyp']);
    await expect(inspectStrictly(tar)).rejects.toThrow('invalid or incomplete tar archive');
  });

  it.each<Readonly<{ name: string; blocks: Array<Uint8Array> }>>([
    {
      name: 'a name that some readers cut at the NUL',
      blocks: [header(`package/a.js\0\n${'a'.repeat(86)}`, 0)],
    },
    { name: 'a character device', blocks: [header('package/dev', 0, '3')] },
    { name: 'a FIFO', blocks: [header('package/pipe', 0, '6')] },
    {
      name: 'an absolute symbolic link',
      blocks: [header('package/link', 0, '2', '', '/etc/passwd')],
    },
    {
      name: 'a symbolic link out of the package',
      blocks: [header('package/lib/link', 0, '2', '', '../../.npmrc')],
    },
    {
      name: 'a hard link out of the package',
      blocks: [header('package/link', 0, '1', '', 'other/file')],
    },
    {
      name: 'a long link name out of the package',
      blocks: [
        ...entry('LongLink', ENCODER.encode('../secret\0'), 'K'),
        header('package/link', 0, '2', '', 'a.js'),
      ],
    },
    {
      name: 'a PAX link path out of the package',
      blocks: [
        ...entry('PaxHeader', paxRecord('linkpath', '../secret'), 'x'),
        header('package/link', 0, '2', '', 'a.js'),
      ],
    },
  ])('rejects $name', async ({ blocks }) => {
    const tar = concat([header('package/a.txt', 0), ...blocks, END]);
    await expect(inspectStrictly(tar)).rejects.toThrow('invalid or incomplete tar archive');
  });

  it('accepts links that stay in the package and returns its package.json', async () => {
    const packageJson = '{"name":"demo","version":"1.0.0"}';
    const tar = concat([
      ...entry('package/package.json', ENCODER.encode(packageJson)),
      ...entry('LongLink', ENCODER.encode('../a.js\0'), 'K'),
      header('package/lib/soft', 0, '2', '', '../a.js'),
      header('package/lib/hard', 0, '1', '', 'package/a.js'),
      END,
    ]);
    await expect(inspectStrictly(tar)).resolves.toEqual({
      hasBindingGyp: false,
      packageJson,
      readme: null,
    });
  });

  it('accepts the harmless extensions that packers write', async () => {
    const tar = concat([
      ...entry('PaxGlobal', paxRecord('comment', 'commit id'), 'g'),
      ...entry('PaxHeader', concat([paxRecord('size', '2'), paxRecord('mtime', '1.5')]), 'x'),
      ...entry('package/a.js', ENCODER.encode('ok')),
      header('package/link', 0, '2', '', 'a.js'),
      END,
    ]);
    await expect(inspectStrictly(tar)).resolves.toEqual({
      hasBindingGyp: false,
      packageJson: null,
      readme: null,
    });
  });
});

describe('readGzipTarEntryFromStream', () => {
  it('streams a single file last-wins and enforces maxFileBytes truncation', async () => {
    const first = ENCODER.encode('benign-content');
    const second = ENCODER.encode('final-content-after-shadow');
    const tar = concat([
      header('package/index.js', first.byteLength),
      ...padded(first),
      header('package/./index.js', second.byteLength),
      ...padded(second),
      new Uint8Array(1024),
    ]);
    const compressed = await gzipTar(tar);
    const full = await readGzipTarEntryFromStream(pieces(compressed), 'index.js', {
      maxBytes: tar.byteLength,
    });
    expect(full).not.toBeNull();
    expect(full?.truncated).toBe(false);
    expect(full?.entry.size).toBe(second.byteLength);
    expect(new TextDecoder().decode(full?.bytes)).toBe('final-content-after-shadow');

    const truncated = await readGzipTarEntryFromStream(pieces(compressed), 'index.js', {
      maxBytes: tar.byteLength,
      maxFileBytes: 5,
    });
    expect(truncated).not.toBeNull();
    expect(truncated?.truncated).toBe(true);
    expect(truncated?.entry.size).toBe(second.byteLength);
    expect(new TextDecoder().decode(truncated?.bytes)).toBe('final');

    await expect(
      readGzipTarEntryFromStream(pieces(compressed), '../secret', { maxBytes: tar.byteLength }),
    ).resolves.toBeNull();
  });
});

describe('inspectGzipTarball', () => {
  it('uses the first root README and preserves GNU long names and PAX path overrides', async () => {
    const readme = ENCODER.encode('first README');
    const wrapper = 'x'.repeat(200);
    const longName = ENCODER.encode(`./${wrapper}/ReAdMe.Markdown\0\0`);
    const pax = concat([
      paxRecord('ignored', 'value'),
      paxRecord('path', `/${wrapper}/binding.gyp`),
    ]);
    const tar = concat([
      header('package/sub/README.md', 0),
      header('package/binding.gyp', 0, '2'),
      header('LongName', longName.byteLength, 'L'),
      ...padded(longName),
      header('PaxGlobal', 0, 'g'),
      header('placeholder', readme.byteLength),
      ...padded(readme),
      header('PaxHeader', pax.byteLength, 'x'),
      ...padded(pax),
      header('placeholder', 0),
      header('package/README.txt', 0),
      new Uint8Array(1024),
    ]);
    const compressed = await gzipTar(tar);
    await expect(
      inspectGzipTarball(pieces(compressed), {
        maxBytes: tar.byteLength,
        maxReadmeBytes: readme.byteLength,
      }),
    ).resolves.toEqual({
      readme: { filename: 'ReAdMe.Markdown', content: 'first README' },
      packageJson: null,
      hasBindingGyp: true,
    });
  });

  it.each<Readonly<{ name: string; blocks: Array<Uint8Array> }>>([
    { name: 'dot segment', blocks: [header('package/./binding.gyp', 0)] },
    { name: 'repeated slashes', blocks: [header('package//binding.gyp', 0)] },
    { name: 'multiple leading dot-slash', blocks: [header('././package/binding.gyp', 0)] },
    { name: 'trailing dot segment', blocks: [header('package/binding.gyp/.', 0)] },
    { name: 'ustar trailing slash prefix', blocks: [header('binding.gyp', 0, '0', 'package/')] },
    { name: 'ustar dot-slash name', blocks: [header('./binding.gyp', 0, '0', 'package')] },
    {
      name: 'PAX last-record-wins',
      blocks: (() => {
        const pax = concat([
          paxRecord('path', 'package/decoy.js'),
          paxRecord('path', 'package/binding.gyp'),
        ]);
        return [header('PaxHeader', pax.byteLength, 'x'), ...padded(pax), header('decoy', 0)];
      })(),
    },
  ])('detects root binding.gyp via $name', async ({ blocks }) => {
    const tar = concat([...blocks, new Uint8Array(1024)]);
    await expect(listPaths(tar)).resolves.toEqual(['binding.gyp']);
    await expect(
      inspectGzipTarball(pieces(await gzipTar(tar)), {
        strict: true,
        maxBytes: tar.byteLength,
        maxReadmeBytes: 1024,
      }),
    ).resolves.toEqual({ hasBindingGyp: true, packageJson: null, readme: null });
  });

  it('rejects malformed PAX records, oversized extensions, traversal, and duplicates in strict mode', async () => {
    const badPax = ENCODER.encode('999 path=package/index.js\n');
    const badPaxTar = concat([
      header('PaxHeader', badPax.byteLength, 'x'),
      ...padded(badPax),
      header('package/index.js', 0),
      new Uint8Array(1024),
    ]);
    await expect(
      inspectGzipTarball(pieces(await gzipTar(badPaxTar)), strictLimits(badPaxTar.byteLength)),
    ).rejects.toThrow(TypeError);

    const oversizedExtension = new Uint8Array(MAX_TAR_EXTENSION_HEADER_BYTES + 1).fill(10);
    const oversizedTar = concat([
      header('PaxHeader', oversizedExtension.byteLength, 'x'),
      ...padded(oversizedExtension),
      header('package/index.js', 0),
      new Uint8Array(1024),
    ]);
    await expect(
      inspectGzipTarball(
        pieces(await gzipTar(oversizedTar)),
        strictLimits(oversizedTar.byteLength),
      ),
    ).rejects.toThrow(TypeError);

    const traversalTar = concat([header('package/sub/../binding.gyp', 0), new Uint8Array(1024)]);
    await expect(
      inspectGzipTarball(
        pieces(await gzipTar(traversalTar)),
        strictLimits(traversalTar.byteLength),
      ),
    ).rejects.toThrow(TypeError);

    const duplicateFileTar = concat([
      header('package/index.js', 0),
      header('package/./index.js', 0),
      new Uint8Array(1024),
    ]);
    await expect(
      inspectGzipTarball(
        pieces(await gzipTar(duplicateFileTar)),
        strictLimits(duplicateFileTar.byteLength),
      ),
    ).rejects.toThrow(TypeError);

    const dirFileCollisionTar = concat([
      header('package/foo/', 0, '5'),
      header('package/foo', 0),
      new Uint8Array(1024),
    ]);
    await expect(
      inspectGzipTarball(
        pieces(await gzipTar(dirFileCollisionTar)),
        strictLimits(dirFileCollisionTar.byteLength),
      ),
    ).rejects.toThrow(TypeError);

    const ancestorCollisionTar = concat([
      header('package/foo', 0),
      header('package/foo/bar.js', 0),
      new Uint8Array(1024),
    ]);
    await expect(
      inspectGzipTarball(
        pieces(await gzipTar(ancestorCollisionTar)),
        strictLimits(ancestorCollisionTar.byteLength),
      ),
    ).rejects.toThrow(TypeError);

    const validNestedTar = concat([
      header('package/dir/', 0, '5'),
      header('package/dir/file.js', 0),
      new Uint8Array(1024),
    ]);
    await expect(
      inspectGzipTarball(
        pieces(await gzipTar(validNestedTar)),
        strictLimits(validNestedTar.byteLength),
      ),
    ).resolves.toEqual({ hasBindingGyp: false, packageJson: null, readme: null });

    const tooManyEntriesTar = concat([
      header('package/a.js', 0),
      header('package/b.js', 0),
      header('package/c.js', 0),
      new Uint8Array(1024),
    ]);
    await expect(
      inspectGzipTarball(
        pieces(await gzipTar(tooManyEntriesTar)),
        strictLimits(tooManyEntriesTar.byteLength, 2),
      ),
    ).rejects.toMatchObject({ _tag: 'TarballTooManyEntries', maxEntries: 2 });
  });

  it('handles large invalid-UTF-8 truncated READMEs in linear time', async () => {
    const invalidBytes = new Uint8Array(87_380).fill(0xff);
    const tail = ENCODER.encode('abccc');
    const readme = concat([invalidBytes, tail]);
    const tar = concat([
      header('package/README.md', readme.byteLength),
      ...padded(readme),
      new Uint8Array(1024),
    ]);
    const compressed = await gzipTar(tar);
    const inspection = await inspectGzipTarball(pieces(compressed), {
      strict: true,
      maxBytes: tar.byteLength,
      maxReadmeBytes: 262_144,
    });
    expect(inspection.readme?.filename).toBe('README.md');
    expect(inspection.readme?.content.endsWith('abcc')).toBe(true);
    expect(inspection.readme?.content.length).toBe(87_384);
  });

  it('rejects archives exceeding MAX_TAR_ENTRIES iteratively without async stack growth', async () => {
    const count = MAX_TAR_ENTRIES + 2;
    const tar = new Uint8Array((count + 2) * 512);
    for (let index = 0; index < count; index += 1) {
      tar.set(header(`package/f${index}.js`, 0), index * 512);
    }

    const compressed = await gzipTar(tar);
    await expect(
      inspectGzipTarball(pieces(compressed), {
        strict: true,
        maxBytes: tar.byteLength,
        maxReadmeBytes: 1024,
      }),
    ).rejects.toMatchObject({
      _tag: 'TarballTooManyEntries',
      maxEntries: MAX_TAR_ENTRIES,
      message: `package tarball has more than ${MAX_TAR_ENTRIES} entries`,
    });
    // Readers that only look for metadata stop at the limit instead of failing.
    await expect(
      inspectGzipTarball(pieces(compressed), { maxBytes: tar.byteLength, maxReadmeBytes: 1024 }),
    ).resolves.toEqual({ hasBindingGyp: false, packageJson: null, readme: null });
  });

  it('matches UTF-8 truncation for malformed bytes, a BOM, and multi-byte characters', async () => {
    const text = ENCODER.encode('\uFEFF\uFEFFé😀');
    const readme = concat([text, new Uint8Array([0x80]), ENCODER.encode('tail')]);
    const tar = concat([header('root/README.md', readme.byteLength), ...padded(readme)]);
    const compressed = await gzipTar(tar);
    const full = new TextDecoder().decode(readme);
    const encoded = ENCODER.encode(full);
    const budgets = Array.from({ length: encoded.byteLength + 2 }, (_, index) => index);
    await Promise.all(
      budgets.map(async (maxReadmeBytes) => {
        const expected =
          encoded.byteLength <= maxReadmeBytes
            ? full
            : new TextDecoder().decode(encoded.subarray(0, maxReadmeBytes)).replace(/\uFFFD+$/, '');
        await expect(
          inspectGzipTarball(pieces(compressed), {
            maxBytes: tar.byteLength,
            maxReadmeBytes,
          }),
        ).resolves.toEqual({
          readme: { filename: 'README.md', content: expected },
          packageJson: null,
          hasBindingGyp: false,
        });
      }),
    );
  });

  it('stops reading metadata at the first malformed tar header without rejecting valid gzip', async () => {
    const malformed = header('package/malformed', 0);
    // Not octal digits, with the same sum so that the checksum stays valid.
    malformed[124] = 65;
    malformed[125] = 31;
    const tar = concat([
      header('package/binding.gyp', 0),
      malformed,
      header('package/README.md', 0),
    ]);
    await expect(
      inspectGzipTarball(pieces(await gzipTar(tar)), {
        maxBytes: tar.byteLength,
        maxReadmeBytes: 12,
      }),
    ).resolves.toEqual({ readme: null, packageJson: null, hasBindingGyp: true });
  });

  it('discards metadata for an entry whose content ends early', async () => {
    const tar = concat([
      header('package/binding.gyp', 0),
      header('package/README.md', 100),
      ENCODER.encode('incomplete'),
    ]);
    await expect(
      inspectGzipTarball(pieces(await gzipTar(tar)), {
        maxBytes: tar.byteLength,
        maxReadmeBytes: 12,
      }),
    ).resolves.toEqual({ readme: null, packageJson: null, hasBindingGyp: true });
  });

  it('enforces the expansion limit and validates the gzip trailer after the tar end marker', async () => {
    const tar = concat([new Uint8Array(512), new Uint8Array(32_768).fill(65)]);
    const compressed = await gzipTar(tar);
    const limits = { maxBytes: tar.byteLength, maxReadmeBytes: 0 };
    await expect(inspectGzipTarball(pieces(compressed), limits)).resolves.toEqual({
      packageJson: null,
      readme: null,
      hasBindingGyp: false,
    });
    await expect(
      inspectGzipTarball(pieces(compressed), {
        ...limits,
        maxBytes: tar.byteLength - 1,
      }),
    ).rejects.toBeInstanceOf(TarballTooLarge);

    compressed[compressed.length - 1] = 255;
    await expect(inspectGzipTarball(pieces(compressed), limits)).rejects.toThrow(Error);
  });
});

describe('packageFileContentType', () => {
  it.each([
    ['lib/index.js', 'text/javascript; charset=utf-8'],
    ['README.MD', 'text/markdown; charset=utf-8'],
    ['index.html', 'application/octet-stream'],
    ['icon.svg', 'application/octet-stream'],
    ['LICENSE', 'application/octet-stream'],
  ])('serves %s as %s', (path, type) => {
    expect(packageFileContentType(path)).toBe(type);
  });
});

/**
 * Builds strict tarball inspection limits for test fixtures.
 */
function strictLimits(maxBytes: number, maxEntries?: number) {
  if (maxEntries === undefined) {
    return { strict: true, maxBytes, maxReadmeBytes: 1024 };
  }

  return { strict: true, maxBytes, maxReadmeBytes: 1024, maxEntries };
}

/**
 * Compresses a test archive while leaving its uncompressed bytes available for comparison.
 */
async function gzipTar(tar: Uint8Array): Promise<Uint8Array> {
  const source: ReadableStream<unknown> = pieces(tar);
  const zipped = source.pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(zipped).arrayBuffer());
}

/**
 * Streams a fixture in small pieces that split variable-length records and gzip chunks.
 */
function pieces(bytes: Uint8Array): ReadableStream<Uint8Array> {
  const chunkBytes = 1024;
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset === bytes.byteLength) {
        controller.close();
        return;
      }

      const chunk = bytes.subarray(offset, offset + chunkBytes);
      controller.enqueue(chunk);
      offset += chunk.byteLength;
    },
  });
}
