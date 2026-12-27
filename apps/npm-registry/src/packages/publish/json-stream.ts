import { Option } from 'effect';

import type {
  ParsedJsonAtom,
  ParsedPublishJsonObject,
  ParsedPublishJsonValue,
} from './json-values.ts';
import type { StoredPublishTarball } from './tarball-storage.ts';

import { failure, invalid, malformedJson, metadataTooLarge } from './failures.ts';
import { emitChunk, readCrossWindowEscape, scanStringWindow } from './json-string.ts';
import { decodeJsonAtom, setProperty } from './json-values.ts';
import {
  isDeprecationPath,
  isManifestPath,
  METADATA_CODE_UNITS,
  MetadataBudget,
} from './metadata-budget.ts';
import { repeatAsync } from './tarball-storage.ts';

/**
 * Size of one UTF-8 decode window when the transport delivers a larger chunk.
 */
const DECODE_WINDOW_BYTES = 64 * 1024;

/**
 * Code units kept of a string in a dropped manifest: enough to tell `deprecated` from longer keys.
 */
const DROPPED_STRING_UNITS = 16;

/**
 * Bounds recursion through client-owned metadata.
 */
const MAX_JSON_DEPTH = 100;

/**
 * Characters that end a JSON primitive.
 */
const JSON_DELIMITER = /[ \t\r\n,\]}]/u;

/**
 * The sink owns decoded binary data and returns a registry-created attachment value.
 */
type TarballSink = (
  consume: (write: (chunk: string) => void | Promise<void>) => Promise<void>,
) => Promise<StoredPublishTarball>;

/**
 * Limits and attachment handling for one document.
 */
type ParsePublishJsonOptions = {
  /**
   * Maximum decoded body bytes.
   */
  maxBytes: number;

  /**
   * README bytes the publish keeps; the rest of a longer README is scanned but not retained.
   */
  maxReadmeBytes: number;

  /**
   * Stores inline tarball data, or null to scan it within the discard budget and drop it.
   */
  spoolTarball: TarballSink | null;

  /**
   * Builds the failure thrown at the first attachment, before any of its data is read. Absent when
   * attachments are allowed.
   */
  refuseAttachments?: () => Error;
};

/**
 * Parses npm publish JSON without retaining its inline tarball string.
 *
 * `npm deprecate` and `npm unpublish pkg@version` send back the whole packument, whose manifests
 * together can be far larger than the metadata of one publish. When a document without attachments
 * outgrows the metadata budget, its version manifests are therefore reduced to their `deprecated`
 * value, the only manifest field such an update may change. A document with attachments never is:
 * it publishes its manifest, so it fails with a 413 instead.
 */
export async function parsePublishJson(
  stream: ReadableStream<Uint8Array>,
  options: ParsePublishJsonOptions,
): Promise<ParsedPublishJsonValue> {
  const reader = stream.getReader();
  const input = new PublishJsonReader(reader, options);
  try {
    const value = await input.value([]);
    if ((await input.nonWhitespace()) !== '') {
      throw malformedJson();
    }

    return value;
  } finally {
    // A failure can happen before EOF while a gzip transform or request source is active.
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/**
 * Parses fixed windows while preserving JSON field order, escaping, and primitive semantics.
 */
class PublishJsonReader {
  /**
   * Decodes UTF-8 incrementally, including multibyte sequences split between windows.
   */
  private readonly decoder = new TextDecoder();

  /**
   * Decoded contents of the current UTF-8 window.
   */
  private text = '';

  /**
   * Next UTF-16 code unit in the current window.
   */
  private position = 0;

  /**
   * Most recent chunk from the HTTP stream.
   */
  private bytes: Uint8Array | undefined;

  /**
   * Next undecoded byte in the current transport chunk.
   */
  private bytePosition = 0;

  /**
   * Total decompressed HTTP body bytes received so far.
   */
  private decodedBytes = 0;

  /**
   * Whether the HTTP stream has ended and the UTF-8 decoder was flushed.
   */
  private eof = false;

  /**
   * Limits on what this document may retain in memory.
   */
  private readonly budget = new MetadataBudget();

  /**
   * Whether an earlier attachment has already reserved the request spool.
   */
  private tarballSeen = false;

  /**
   * Finds the first token after a run of JSON whitespace.
   */
  private readonly nonWhitespaceSearch = /[^ \t\r\n]/gu;

  /**
   * Input stream for the publish document.
   */
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;

  /**
   * Limits and attachment handlers for this document.
   */
  private readonly options: ParsePublishJsonOptions;

  constructor(reader: ReadableStreamDefaultReader<Uint8Array>, options: ParsePublishJsonOptions) {
    this.reader = reader;
    this.options = options;
  }

  /**
   * Parses one value at the specified document path.
   */
  async value(path: Array<string>): Promise<ParsedPublishJsonValue> {
    if (isManifestPath(path)) {
      this.budget.inManifest = true;
      const manifest = await this.anyValue(path);
      this.budget.inManifest = false;
      return this.budget.keptManifest(manifest);
    }

    if (isDeprecationPath(path)) {
      this.budget.inManifest = false;
      const deprecated = await this.anyValue(path);
      this.budget.inManifest = true;
      return deprecated;
    }

    return this.anyValue(path);
  }

  /**
   * Parses one value and counts it against the structural limits.
   */
  private async anyValue(path: Array<string>): Promise<ParsedPublishJsonValue> {
    if (path.length > MAX_JSON_DEPTH) {
      throw metadataTooLarge();
    }

    this.budget.countValue();
    const first = await this.nonWhitespace();
    switch (first) {
      case '{':
        return this.object(path);
      case '[':
        return this.array(path);
      case '"':
        return this.fieldString(path);
      default:
        return this.atom();
    }
  }

  /**
   * Skips JSON whitespace and returns the next code unit or an empty string at EOF.
   */
  async nonWhitespace(): Promise<string> {
    let found = '';
    await repeatAsync(async () => {
      if (!(await this.ready())) {
        return false;
      }

      this.nonWhitespaceSearch.lastIndex = this.position;
      const next = this.nonWhitespaceSearch.exec(this.text);
      if (next !== null) {
        this.position = next.index;
        found = next[0];
        return false;
      }

      this.position = this.text.length;
      return true;
    });
    return found;
  }

  /**
   * Parses own properties and preserves JSON semantics for names such as **proto**.
   */
  private async object(path: Array<string>): Promise<ParsedPublishJsonObject> {
    this.position += 1;
    const result: ParsedPublishJsonObject = {};
    if (path.length === 1 && path[0] === 'versions') {
      this.budget.versions = result;
    }

    if ((await this.nonWhitespace()) === '}') {
      this.position += 1;
      return result;
    }

    await repeatAsync(async () => {
      if ((await this.nonWhitespace()) !== '"') {
        throw malformedJson();
      }

      if (path.length === 1 && path[0] === '_attachments') {
        if (this.options.refuseAttachments !== undefined) {
          throw this.options.refuseAttachments();
        }

        this.budget.openAttachment();
      }

      const key = await this.retainedString();
      if ((await this.nonWhitespace()) !== ':') {
        throw malformedJson();
      }

      this.position += 1;
      const childPath = [...path, key];
      const value = await this.value(childPath);
      if (!this.budget.isDropping() || isDeprecationPath(childPath)) {
        setProperty(result, key, value);
      }

      const boundary = await this.nonWhitespace();
      this.position += 1;
      if (boundary === '}') {
        return false;
      }

      if (boundary !== ',') {
        throw malformedJson();
      }

      return true;
    });
    return result;
  }

  /**
   * Parses a list while counting each element against the structural limits.
   */
  private async array(path: Array<string>): Promise<Array<ParsedPublishJsonValue>> {
    this.position += 1;
    const result: Array<ParsedPublishJsonValue> = [];
    if ((await this.nonWhitespace()) === ']') {
      this.position += 1;
      return result;
    }

    await repeatAsync(async () => {
      const element = await this.value([...path, '']);
      if (!this.budget.isDropping()) {
        result.push(element);
      }

      const boundary = await this.nonWhitespace();
      this.position += 1;
      if (boundary === ']') {
        return false;
      }

      if (boundary !== ',') {
        throw malformedJson();
      }

      return true;
    });
    return result;
  }

  /**
   * Routes inline tarball data to storage and retains ordinary JSON strings.
   */
  private async fieldString(path: Array<string>): Promise<string | null | StoredPublishTarball> {
    if (
      path.length === 3 &&
      path[0] === '_attachments' &&
      path[1]?.endsWith('.tgz') &&
      path[2] === 'data'
    ) {
      if (this.options.spoolTarball === null) {
        await this.string(() => undefined, true);
        return null;
      }

      if (this.tarballSeen) {
        throw failure(
          400,
          'publish_invalid',
          'exactly one tarball attachment is required',
          'E_ATTACHMENT_MISSING',
        );
      }

      this.tarballSeen = true;
      return this.options.spoolTarball((write) => this.string(write));
    }

    if (path.length === 1 && path[0] === 'readme') {
      // Validation truncates README text by UTF-8 bytes. Keeping that many UTF-16
      // units (plus a boundary unit) is enough to reproduce its prefix.
      return this.retainedString(Math.min(this.options.maxReadmeBytes + 1, METADATA_CODE_UNITS));
    }

    return this.retainedString();
  }

  /**
   * Collects a metadata string within the shared budget and optional field-specific limit.
   */
  private async retainedString(limit?: number): Promise<string> {
    let value = '';
    await this.string(
      (chunk) => {
        if (this.budget.isDropping()) {
          value += chunk.slice(0, Math.max(0, DROPPED_STRING_UNITS - value.length));
          return;
        }

        if (limit === undefined) {
          this.budget.spend(chunk.length);
          value += chunk;
          return;
        }

        const room = Math.max(0, limit - value.length);
        if (room > 0) {
          const retained = chunk.slice(0, room);
          this.budget.spend(retained.length);
          value += retained;
        }
      },
      false,
      limit === undefined ? undefined : () => value.length >= limit,
    );
    return value;
  }

  /**
   * Emits decoded fragments of one JSON string and stops at its closing quote.
   *
   * Loops synchronously within the current buffered 64 KiB text window before awaiting either a
   * stream refill or an async write callback so dense escapes never amplify microtasks.
   */
  private async string(
    write: (chunk: string) => void | Promise<void>,
    chargeDiscarded = false,
    isDiscarding?: () => boolean,
  ): Promise<void> {
    this.position += 1;
    const state = { closed: false };
    await repeatAsync(async () => {
      if (!(await this.ready())) {
        return false;
      }

      const startPosition = this.position;
      const scanned = scanStringWindow(this.text, this.position);
      this.position = scanned.nextPosition;
      state.closed = scanned.closed;
      if (chargeDiscarded || isDiscarding?.() === true) {
        this.budget.spendDiscarded(this.position - startPosition);
      }

      await emitChunk(write, scanned.chunk);
      if (scanned.pendingEscape) {
        const escaped = await readCrossWindowEscape(() => this.character());
        if (chargeDiscarded || isDiscarding?.() === true) {
          this.budget.spendDiscarded(1);
        }

        await emitChunk(write, escaped);
      }

      return !state.closed;
    });
    if (!state.closed) {
      throw malformedJson();
    }
  }

  /**
   * Consumes one code unit, failing on an unexpected end of input.
   */
  private async character(): Promise<string> {
    if (this.position < this.text.length) {
      return this.text.charAt(this.position++);
    }

    if (!(await this.ready())) {
      throw malformedJson();
    }

    return this.text.charAt(this.position++);
  }

  /**
   * Decodes a JSON number, boolean, or null within the metadata budget.
   */
  private async atom(): Promise<ParsedJsonAtom> {
    let atom = '';
    await repeatAsync(async () => {
      if (!(await this.ready())) {
        return false;
      }

      const remaining = this.text.slice(this.position);
      const boundary = remaining.search(JSON_DELIMITER);
      const piece = boundary === -1 ? remaining : remaining.slice(0, boundary);
      this.budget.spend(piece.length);
      atom += piece;
      if (atom.length > METADATA_CODE_UNITS) {
        throw metadataTooLarge();
      }

      this.position += piece.length;
      return boundary === -1;
    });
    const parsed = decodeJsonAtom(atom);
    if (Option.isNone(parsed)) {
      throw malformedJson();
    }

    return parsed.value;
  }

  /**
   * Provides a nonempty text window unless the document has ended.
   */
  private async ready(): Promise<boolean> {
    if (this.position < this.text.length) {
      return true;
    }

    if (this.eof) {
      return false;
    }

    await repeatAsync(async () => {
      await this.refill();
      return this.position >= this.text.length && !this.eof;
    });
    return this.position < this.text.length;
  }

  /**
   * Reads or decodes the next window and enforces the decoded body byte limit.
   */
  private async refill(): Promise<void> {
    if (this.bytes === undefined || this.bytePosition >= this.bytes.byteLength) {
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        next = await this.reader.read();
      } catch {
        throw invalid('request body could not be decoded');
      }

      if (next.done) {
        this.eof = true;
        this.position = 0;
        this.text = this.decoder.decode();
        return;
      }

      this.decodedBytes += next.value.byteLength;
      if (this.decodedBytes > this.options.maxBytes) {
        throw failure(
          413,
          'payload_too_large',
          'request body exceeds configured limit',
          'E_PAYLOAD_TOO_LARGE',
        );
      }

      this.bytes = next.value;
      this.bytePosition = 0;
    }

    const end = this.bytePosition + DECODE_WINDOW_BYTES;
    this.text = this.decoder.decode(this.bytes.subarray(this.bytePosition, end), { stream: true });
    this.bytePosition = end;
    this.position = 0;
  }
}
