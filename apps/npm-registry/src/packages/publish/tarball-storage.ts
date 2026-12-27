import { Ids, toHex } from '@tarlane/crypto';
import { ObjectStorage, StorageError } from '@tarlane/storage';
import { Effect } from 'effect';

import { failure } from './failures.ts';

/**
 * R2 requires every nonfinal multipart part to be at least 5 MiB.
 */
const UPLOAD_PART_BYTES = 5 * 1024 * 1024;

/**
 * Standard padded base64 alphabet accepted by npm publish.
 */
const BASE64_RUN = /^[A-Za-z0-9+/]*={0,2}$/u;

/**
 * Number of encoded characters in a base64 quartet.
 */
const BASE64_GROUP = 4;

/**
 * Batches small JSON string fragments such as escaped slash characters.
 */
const BASE64_DECODE_WINDOW = 64 * 1024;

/**
 * Most small packages fit without allocating a full multipart buffer.
 */
const INITIAL_UPLOAD_BUFFER_BYTES = 64 * 1024;

/**
 * Fields describing a completed, digested tarball stored in R2.
 */
export type StoredPublishTarballInit = {
  /**
   * Temporary R2 object key where the spooled tarball is stored.
   */
  key: string;

  /**
   * Decoded tarball size in bytes.
   */
  length: number;

  /**
   * Lowercase hex SHA-1 digest of the tarball bytes.
   */
  sha1: string;

  /**
   * Lowercase hex SHA-512 digest of the tarball bytes.
   */
  sha512Hex: string;

  /**
   * SRI `sha512-...` integrity string of the tarball bytes.
   */
  sha512Integrity: string;
};

/**
 * Local capability that a JSON attachment cannot carry.
 */
const spoolIdentity = Symbol('StoredPublishTarball');

/**
 * Attachment created by this registry from a completed, digested R2 upload.
 */
export class StoredPublishTarball {
  /**
   * Identifies an upload digested by this registry.
   */
  readonly [spoolIdentity] = true;

  /**
   * Temporary R2 object key where the spooled tarball is stored.
   */
  readonly key: string;

  /**
   * Decoded tarball size in bytes.
   */
  readonly length: number;

  /**
   * Lowercase hex SHA-1 digest of the tarball bytes.
   */
  readonly sha1: string;

  /**
   * Lowercase hex SHA-512 digest of the tarball bytes.
   */
  readonly sha512Hex: string;

  /**
   * SRI `sha512-...` integrity string of the tarball bytes.
   */
  readonly sha512Integrity: string;

  constructor(init: StoredPublishTarballInit) {
    this.key = init.key;
    this.length = init.length;
    this.sha1 = init.sha1;
    this.sha512Hex = init.sha512Hex;
    this.sha512Integrity = init.sha512Integrity;
  }
}

/**
 * Only an in-process upload can construct a trusted spool handle. JSON data cannot.
 */
export function isStoredPublishTarball(value: unknown): value is StoredPublishTarball {
  return typeof value === 'object' && value !== null && spoolIdentity in value;
}

/**
 * Runs an asynchronous step sequentially until it returns `false`, without accumulating promise
 * chains or using `await` inside a loop.
 */
export function repeatAsync(step: () => Promise<boolean>): Promise<void> {
  return step().then((keepGoing) => (keepGoing ? repeatAsync(step) : undefined));
}

/**
 * Wraps an untyped Workers `ReadableStream` (such as `DecompressionStream.readable` or
 * `R2ObjectBody.body`) into a strictly typed `ReadableStream<Uint8Array>`.
 */
export function asByteStream(source: ReadableStream<unknown>): ReadableStream<Uint8Array> {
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

      controller.enqueue(toUint8ArrayChunk(chunk.value));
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
 * Extracts a `Uint8Array` view from a stream chunk.
 */
function toUint8ArrayChunk(value: unknown): Uint8Array {
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }

  throw new TypeError('Expected binary stream chunk to be an ArrayBufferView.');
}

/**
 * Reserves a temporary key and removes it when the enclosing publish operation has completed or
 * failed. The staged orphan sweep also covers the prefix.
 */
export const makeTarballSpool = Effect.fnUntraced(function* () {
  const ids = yield* Ids;
  const storage = yield* ObjectStorage;
  const state = yield* Effect.acquireRelease(
    Effect.map(ids.uuid, (id) => ({ key: `_staged/${id}/.upload`, opened: false })),
    ({ key, opened }) => (opened ? storage.deleteQuietly([key]) : Effect.void),
  );
  return { storage, state };
});

/**
 * Streams one base64 attachment into a temporary R2 object, validating and hashing it.
 */
export async function spoolTarball(
  bucket: R2Bucket,
  key: string,
  maxBytes: number,
  consume: (write: (base64: string) => void | Promise<void>) => Promise<void>,
): Promise<StoredPublishTarball> {
  const upload = new TarballUpload(bucket, key, maxBytes);
  const digests = new TarballDigests();
  let pending = '';
  /**
   * Decodes complete quartets and reserves any padding for the end of the JSON string.
   */
  const decode = async (allowPadding: boolean) => {
    if (!BASE64_RUN.test(pending)) {
      throw badBase64();
    }

    const count = pending.length - (pending.length % BASE64_GROUP);
    const paddingAt = pending.indexOf('=');
    if (paddingAt !== -1 && paddingAt < count) {
      if (count !== pending.length) {
        throw badBase64();
      }

      if (!allowPadding) {
        const endOfPlainGroups = paddingAt - (paddingAt % BASE64_GROUP);
        const plain = pending.slice(0, endOfPlainGroups);
        pending = pending.slice(endOfPlainGroups);
        await writeDecoded(plain, upload, digests);
        return;
      }
    }

    const data = pending.slice(0, count);
    pending = pending.slice(count);
    await writeDecoded(data, upload, digests);
  };

  try {
    await consume((chunk) => {
      pending += chunk;
      return pending.length >= BASE64_DECODE_WINDOW ? decode(false) : undefined;
    });
    await decode(true);
    if (pending !== '' || upload.length === 0) {
      throw badBase64();
    }

    await upload.finish();
    return await digests.finish(key, upload.length);
  } catch (cause) {
    await Promise.all([upload.abort(), digests.abort(cause)]);
    throw cause;
  }
}

/**
 * Decodes at most two input windows, then forwards the bytes with backpressure.
 */
async function writeDecoded(
  data: string,
  upload: TarballUpload,
  digests: TarballDigests,
): Promise<void> {
  if (data.length === 0) {
    return;
  }

  const binary = atob(data);
  const decoded = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    decoded[index] = binary.charCodeAt(index);
  }

  await upload.write(decoded);
  await digests.write(decoded);
}

/**
 * Streams an R2 object body through SHA-1 and SHA-512 digest streams.
 */
async function digestByteStream(
  body: ReadableStream<unknown>,
  key: string,
  size: number,
): Promise<StoredPublishTarball> {
  const digests = new TarballDigests();
  const reader = body.getReader();
  try {
    await repeatAsync(async () => {
      const chunk = await reader.read();
      if (chunk.done) {
        return false;
      }

      await digests.write(toUint8ArrayChunk(chunk.value));
      return true;
    });
    return await digests.finish(key, size);
  } catch (cause) {
    await digests.abort(cause);
    throw cause;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/**
 * Reopens an existing staged tarball and verifies its digest without buffering it.
 */
export const readStoredPublishTarball = Effect.fnUntraced(function* (
  key: string,
  maxBytes: number,
) {
  const storage = yield* ObjectStorage;
  const object = yield* storage.get(key);
  if (object === null) {
    return yield* missingTarball(key);
  }

  if (object.size > maxBytes) {
    yield* Effect.promise(() => object.body.cancel().catch(() => undefined));
    return yield* tarballTooLarge();
  }

  return yield* Effect.tryPromise({
    try: () => digestByteStream(object.body, key, object.size),
    catch: (cause) => new StorageError({ operation: 'digestStagedTarball', key, cause }),
  });
});

/**
 * Copies a validated tarball through the R2 body's fixed-length stream.
 */
export const putPublishTarball = Effect.fnUntraced(function* (
  target: string,
  tarball: { content: Uint8Array | StoredPublishTarball; contentType: string },
) {
  const storage = yield* ObjectStorage;
  const content = tarball.content;
  const httpMetadata = { contentType: tarball.contentType };
  if (isStoredPublishTarball(content)) {
    const body = yield* openPublishTarball(content.key);
    return yield* storage.put(target, body, { sha512: content.sha512Hex, httpMetadata });
  }

  return yield* storage.put(target, content, { httpMetadata });
});

/**
 * Opens an already validated archive for streaming reads or copies.
 */
export const openPublishTarball = Effect.fnUntraced(function* (key: string) {
  const storage = yield* ObjectStorage;
  const object = yield* storage.get(key);
  if (object === null) {
    return yield* missingTarball(key);
  }

  return object.body;
});

/**
 * Builds the npm error for malformed inline attachment data.
 */
function badBase64() {
  return failure(
    400,
    'publish_invalid',
    'tarball attachment data is invalid',
    'E_ATTACHMENT_INVALID',
  );
}

/**
 * Builds the payload failure for decoded tarball bytes.
 */
function tarballTooLarge() {
  return failure(
    413,
    'payload_too_large',
    'tarball exceeds maximum publish size',
    'E_PAYLOAD_TOO_LARGE',
  );
}

/**
 * Builds the storage failure for a missing validated upload.
 */
function missingTarball(key: string): StorageError {
  return new StorageError({
    operation: 'getPublishTarball',
    key,
    cause: new Error('publish tarball is missing'),
  });
}

/**
 * Starts a multipart upload only after one full part has been buffered.
 */
class TarballUpload {
  /**
   * Decoded tarball bytes accepted so far.
   */
  length = 0;

  /**
   * One bounded R2 part, grown as needed for small uploads.
   */
  private buffer = new Uint8Array(INITIAL_UPLOAD_BUFFER_BYTES);

  /**
   * Number of unread bytes in the current part.
   */
  private buffered = 0;

  /**
   * Multipart handle, present once the object needs a second part.
   */
  private multipart: R2MultipartUpload | undefined;

  /**
   * Part numbers and ETags required to complete the multipart upload.
   */
  private readonly uploaded: Array<R2UploadedPart> = [];

  /**
   * Bucket receiving the multipart upload.
   */
  private readonly bucket: R2Bucket;

  /**
   * Destination key for this upload.
   */
  private readonly key: string;

  /**
   * Maximum bytes accepted by this reader or writer.
   */
  private readonly maxBytes: number;

  constructor(bucket: R2Bucket, key: string, maxBytes: number) {
    this.bucket = bucket;
    this.key = key;
    this.maxBytes = maxBytes;
  }

  /**
   * Adds a chunk and awaits its bounded downstream writers.
   */
  async write(chunk: Uint8Array): Promise<void> {
    this.length += chunk.byteLength;
    if (this.length > this.maxBytes) {
      throw tarballTooLarge();
    }

    let offset = 0;
    await repeatAsync(async () => {
      if (offset >= chunk.byteLength) {
        return false;
      }

      if (this.buffered === this.buffer.byteLength) {
        if (this.buffer.byteLength < UPLOAD_PART_BYTES) {
          const expanded = new Uint8Array(Math.min(this.buffer.byteLength * 2, UPLOAD_PART_BYTES));
          expanded.set(this.buffer);
          this.buffer = expanded;
        } else {
          await this.flushPart();
        }
      }

      const take = Math.min(chunk.byteLength - offset, this.buffer.byteLength - this.buffered);
      this.buffer.set(chunk.subarray(offset, offset + take), this.buffered);
      this.buffered += take;
      offset += take;
      return offset < chunk.byteLength;
    });
  }

  /**
   * Closes all writers and returns the completed object or digests.
   */
  async finish(): Promise<void> {
    if (this.multipart === undefined) {
      await this.bucket.put(this.key, this.chunk());
    } else {
      await this.flushPart();
      await this.multipart.complete(this.uploaded);
    }
  }

  /**
   * Releases storage or digest resources after a failed upload.
   */
  async abort(): Promise<void> {
    await this.multipart?.abort().catch(() => undefined);
  }

  /**
   * Uploads the next part and reuses the buffer after R2 accepts it.
   */
  private async flushPart(): Promise<void> {
    this.multipart ??= await this.bucket.createMultipartUpload(this.key);
    const part = await this.multipart.uploadPart(this.uploaded.length + 1, this.chunk());
    this.uploaded.push(part);
    this.buffered = 0;
  }

  /**
   * Returns the used portion of the current part without copying it.
   */
  private chunk(): Uint8Array {
    return this.buffer.subarray(0, this.buffered);
  }
}

/**
 * Computes the three hash encodings required by npm and Sigstore.
 */
class TarballDigests {
  /**
   * Streaming SHA-1 used by npm shasum.
   */
  private readonly sha1 = new crypto.DigestStream('SHA-1');

  /**
   * Streaming SHA-512 used by integrity and provenance.
   */
  private readonly sha512 = new crypto.DigestStream('SHA-512');

  /**
   * Writer that feeds the SHA-1 stream.
   */
  private readonly sha1Writer = this.sha1.getWriter();

  /**
   * Writer that feeds the SHA-512 stream.
   */
  private readonly sha512Writer = this.sha512.getWriter();

  /**
   * Settles once both digest streams close.
   */
  private readonly digests = Promise.all([this.sha1.digest, this.sha512.digest]);

  constructor() {
    // The operation that owns the writers observes errors and aborts both.
    this.sha1Writer.closed.catch(() => undefined);
    this.sha512Writer.closed.catch(() => undefined);
    this.digests.catch(() => undefined);
  }

  /**
   * Adds a chunk and awaits its bounded downstream writers.
   */
  async write(chunk: Uint8Array): Promise<void> {
    await Promise.all([this.sha1Writer.write(chunk), this.sha512Writer.write(chunk)]);
  }

  /**
   * Closes all writers and returns the completed object or digests.
   */
  async finish(key: string, length: number): Promise<StoredPublishTarball> {
    await Promise.all([this.sha1Writer.close(), this.sha512Writer.close()]);
    const [sha1, sha512] = await this.digests;
    const integrity = `sha512-${btoa(String.fromCharCode(...new Uint8Array(sha512)))}`;
    return new StoredPublishTarball({
      key,
      length,
      sha1: toHex(new Uint8Array(sha1)),
      sha512Hex: toHex(new Uint8Array(sha512)),
      sha512Integrity: integrity,
    });
  }

  /**
   * Releases storage or digest resources after a failed upload.
   */
  async abort(cause: unknown): Promise<void> {
    await Promise.all([
      this.sha1Writer.abort(cause).catch(() => undefined),
      this.sha512Writer.abort(cause).catch(() => undefined),
    ]);
  }
}
