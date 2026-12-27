import type { TarExtensions, TarHeader } from './header.ts';
import type { TarReader } from './reader.ts';

import { TarballTooManyEntries } from './errors.ts';
import { applyTarExtension, emptyTarExtensions, readTarHeader, TAR_BLOCK_BYTES } from './header.ts';
import { isZeroBlock, MAX_TAR_EXTENSION_HEADER_BYTES, maxTarHeaders } from './path.ts';
import { runWhileAsync } from './reader.ts';

/**
 * A header that describes a file system entry.
 */
export type TarEntryHeader = Extract<TarHeader, { kind: 'entry' }>;

/**
 * How to walk an archive.
 */
type TarWalkOptions = {
  /**
   * Reject the archive unless it is complete and every tar reader finds the same entries in it.
   * Otherwise the walk ends quietly at the first header it cannot follow.
   */
  readonly strict: boolean;

  /**
   * Maximum entries accepted, not counting extension headers.
   */
  readonly maxEntries: number;

  /**
   * Reads the entry's body and returns whether the walk can continue.
   */
  readonly onEntry: (header: TarEntryHeader) => Promise<boolean>;
};

/**
 * Position in the archive and the extension fields that apply there.
 */
type TarWalkState = TarWalkOptions & {
  /**
   * Bounded reader over the unpacked archive.
   */
  readonly tar: TarReader;

  /**
   * Reusable header block.
   */
  readonly block: Uint8Array;

  /**
   * Extension fields for later entries.
   */
  readonly extensions: TarExtensions;

  /**
   * Whether the previous block was the first half of the end marker.
   */
  sawZeroBlock: boolean;

  /**
   * Headers read so far.
   */
  headerCount: number;

  /**
   * Entries read so far, not counting extension headers.
   */
  entryCount: number;
};

/**
 * Result of one step: go on, stop at the end marker, or stop because the archive is malformed.
 */
type TarWalkStep = 'continue' | 'end' | 'malformed';

/**
 * Walks a tar archive header by header.
 *
 * Fails with a TypeError for a malformed archive and with {@link TarballTooManyEntries} past the
 * entry limit, but only in strict mode.
 */
export async function walkTar(tar: TarReader, options: TarWalkOptions): Promise<void> {
  const state: TarWalkState = {
    ...options,
    tar,
    block: new Uint8Array(TAR_BLOCK_BYTES),
    extensions: emptyTarExtensions(),
    sawZeroBlock: false,
    headerCount: 0,
    entryCount: 0,
  };
  let step: TarWalkStep = 'continue';
  await runWhileAsync(async () => {
    step = await walkBlock(state);
    return step === 'continue';
  });
  assertComplete(step, options.strict);
}

/**
 * Throws when a strict walk did not reach the end marker.
 */
function assertComplete(step: TarWalkStep, strict: boolean): void {
  if (strict && step !== 'end') {
    throw new TypeError('invalid or incomplete tar archive');
  }
}

/**
 * Reads one header block with its body. Two zero blocks in a row end the archive.
 */
async function walkBlock(state: TarWalkState): Promise<TarWalkStep> {
  if (!(await state.tar.readInto(state.block))) {
    return 'malformed';
  }

  if (isZeroBlock(state.block)) {
    const isEnd = state.sawZeroBlock;
    state.sawZeroBlock = true;
    return isEnd ? 'end' : 'continue';
  }

  if (state.sawZeroBlock && state.strict) {
    return 'malformed';
  }

  state.sawZeroBlock = false;
  state.headerCount += 1;
  if (state.headerCount > maxTarHeaders(state.maxEntries)) {
    return 'malformed';
  }

  return (await walkHeader(state)) ? 'continue' : 'malformed';
}

/**
 * Follows one header and returns whether the walk can continue.
 */
async function walkHeader(state: TarWalkState): Promise<boolean> {
  const header = readTarHeader(state.block, state.extensions);
  if (header.kind === 'unreadable') {
    return false;
  }

  if (header.kind === 'ignored') {
    return !state.strict;
  }

  if (state.strict && !header.unambiguous) {
    return false;
  }

  if (state.strict && header.kind === 'entry' && !header.allowed) {
    return false;
  }

  const isComplete =
    header.kind === 'extension'
      ? await readExtension(state, header.typeflag, header.size)
      : await visitEntry(state, header);
  const padding = (TAR_BLOCK_BYTES - (header.size % TAR_BLOCK_BYTES)) % TAR_BLOCK_BYTES;
  return isComplete && state.tar.consume(padding);
}

/**
 * Reads the body of an extension header and applies it.
 */
async function readExtension(
  state: TarWalkState,
  typeflag: string,
  size: number,
): Promise<boolean> {
  if (size > MAX_TAR_EXTENSION_HEADER_BYTES) {
    return false;
  }

  const content = new Uint8Array(size);
  if (!(await state.tar.readInto(content))) {
    return false;
  }

  const result = applyTarExtension(typeflag, content, state.extensions);
  return result === 'applied' || (result === 'ambiguous' && !state.strict);
}

/**
 * Counts an entry and hands it to the caller, which reads its body.
 */
async function visitEntry(state: TarWalkState, header: TarEntryHeader): Promise<boolean> {
  state.extensions.pending = {};
  state.entryCount += 1;
  if (state.entryCount <= state.maxEntries) {
    return state.onEntry(header);
  }

  if (state.strict) {
    throw new TarballTooManyEntries({
      maxEntries: state.maxEntries,
      message: `package tarball has more than ${state.maxEntries} entries`,
    });
  }

  return false;
}
