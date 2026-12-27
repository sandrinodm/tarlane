import { DateTime, Effect, Layer } from 'effect';

import { ObjectStorage } from '../storage.ts';

/**
 * One stored object in the memory layer.
 */
type StoredObject = {
  /**
   * Object bytes.
   */
  readonly bytes: Uint8Array;

  /**
   * HTTP metadata given at write time.
   */
  readonly httpMetadata: R2HTTPMetadata | undefined;

  /**
   * Custom metadata given at write time.
   */
  readonly customMetadata: Record<string, string> | undefined;

  /**
   * Write time from the Effect clock.
   */
  readonly uploaded: Date;

  /**
   * Content hash standing in for R2's etag.
   */
  readonly etag: string;
};

/**
 * Page size R2 uses for `list` when the caller gives no limit.
 */
const R2_DEFAULT_LIST_LIMIT = 1000;

/**
 * FNV-1a 64-bit offset basis, the starting state of the content hash.
 */
const FNV1A_OFFSET_BASIS_64 = 0xcb_f2_9c_e4_84_22_23_25n;

/**
 * FNV-1a 64-bit prime, multiplied in after each byte of the content hash.
 */
const FNV1A_PRIME_64 = 0x1_00_00_00_01_b3n;

/**
 * Width of the content hash's state in bits.
 */
const UINT64_BITS = 64;

/**
 * Hex digits in one 64-bit value.
 */
const HEX_DIGITS_PER_UINT64 = 16;

/**
 * Failure message for R2 features the memory layer does not model.
 */
const unsupported = (feature: string) => `${feature} is not supported by the memory layer`;

/**
 * Error for multipart uploads, which the memory layer does not model.
 */
const multipartUnsupported = () => new Error(unsupported('Multipart uploads'));

/**
 * In-memory `ObjectStorage` for tests that do not run in workerd.
 *
 * It implements `get`, `head`, `put`, `delete`, `deleteQuietly` and `list` (`prefix`, `limit` and
 * `cursor` only). Options and operations it does not model, such as ranges, conditionals,
 * delimiters and multipart uploads, die with a "not supported by the memory layer" defect instead
 * of being ignored. Every build of the layer starts empty.
 */
export const layerMemoryObjectStorage: Layer.Layer<ObjectStorage> = Layer.sync(
  ObjectStorage,
  makeMemoryStorage,
);

/**
 * Builds a fresh, empty memory-backed storage service.
 */
function makeMemoryStorage(): ObjectStorage['Service'] {
  const objects = new Map<string, StoredObject>();

  return ObjectStorage.of({
    get: (key, options) =>
      Effect.suspend(() => {
        if (options !== undefined && Object.keys(options).length > 0) {
          return Effect.die(new Error(unsupported('R2 get options')));
        }

        const stored = objects.get(key);
        return Effect.succeed(stored === undefined ? null : toObjectBody(key, stored));
      }),
    head: (key) =>
      Effect.sync(() => {
        const stored = objects.get(key);
        return stored === undefined ? null : toObject(key, stored);
      }),
    put: (key, value, options) => putObject(objects, key, value, options),
    delete: (keys) =>
      Effect.sync(() => {
        for (const key of Array.isArray(keys) ? keys : [keys]) {
          objects.delete(key);
        }
      }),
    deleteQuietly: (keys) =>
      Effect.sync(() => {
        for (const key of keys) {
          objects.delete(key);
        }
      }),
    list: (options) => Effect.suspend(() => listObjects(objects, options)),
    createMultipartUpload: () => Effect.die(multipartUnsupported()),
    resumeMultipartUpload: () => {
      throw multipartUnsupported();
    },
    use: () => Effect.die(new Error(unsupported('ObjectStorage.use'))),
  });
}

/**
 * Writes one object into the memory map and returns its metadata. Put options other than the HTTP
 * and custom metadata die, because the memory layer does not model them.
 */
const putObject = Effect.fnUntraced(function* (
  objects: Map<string, StoredObject>,
  key: string,
  value: Parameters<R2Bucket['put']>[1],
  options: R2PutOptions | undefined,
): Effect.fn.Return<R2Object> {
  const unknownOptions = Object.entries(options ?? {}).filter(
    ([name, option]) =>
      option !== undefined && name !== 'httpMetadata' && name !== 'customMetadata',
  );
  if (unknownOptions.length > 0) {
    return yield* Effect.die(new Error(unsupported(`R2 put option ${unknownOptions[0]?.[0]}`)));
  }

  const bytes = yield* Effect.promise(() => toBytes(value));
  const stored: StoredObject = {
    bytes,
    httpMetadata: toHttpMetadata(options?.httpMetadata),
    customMetadata: options?.customMetadata,
    uploaded: DateTime.toDateUtc(yield* DateTime.now),
    etag: contentHash(bytes),
  };
  objects.set(key, stored);
  return toObject(key, stored);
});

/**
 * Lists one page of the memory map in key order. List options other than `prefix`, `limit` and
 * `cursor` die, because the memory layer does not model them.
 */
function listObjects(
  objects: Map<string, StoredObject>,
  options: R2ListOptions | undefined,
): Effect.Effect<R2Objects> {
  const {
    prefix = '',
    limit = R2_DEFAULT_LIST_LIMIT,
    cursor,
    delimiter,
    startAfter,
    include,
  } = options ?? {};
  if (delimiter !== undefined) {
    return Effect.die(new Error(unsupported('R2 list option delimiter')));
  }

  if (startAfter !== undefined) {
    return Effect.die(new Error(unsupported('R2 list option startAfter')));
  }

  if (include !== undefined) {
    return Effect.die(new Error(unsupported('R2 list option include')));
  }

  const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).toSorted();
  const start = cursor === undefined ? 0 : keys.findIndex((key) => key > cursor);
  const page = start === -1 ? [] : keys.slice(start, start + limit);
  const last = page.at(-1);
  const truncated = last !== undefined && keys.indexOf(last) < keys.length - 1;
  const listed: Array<R2Object> = [];
  for (const key of page) {
    const stored = objects.get(key);
    if (stored !== undefined) {
      listed.push(toObject(key, stored));
    }
  }

  return Effect.succeed(
    truncated
      ? { objects: listed, delimitedPrefixes: [], truncated: true, cursor: last }
      : { objects: listed, delimitedPrefixes: [], truncated: false },
  );
}

/**
 * Plain object shape matching `R2Object` without class-prototype spread restrictions.
 */
type StoredObjectMetadata = {
  /**
   * Object key in the memory bucket.
   */
  readonly key: string;

  /**
   * Synthetic object version matching the content hash etag.
   */
  readonly version: string;

  /**
   * Object payload length in bytes.
   */
  readonly size: number;

  /**
   * Unquoted content hash etag.
   */
  readonly etag: string;

  /**
   * Quoted HTTP ETag header value.
   */
  readonly httpEtag: string;

  /**
   * R2 checksums stub.
   */
  readonly checksums: R2Checksums;

  /**
   * Upload timestamp recorded from the Effect clock.
   */
  readonly uploaded: Date;

  /**
   * Storage class reported on R2 metadata objects.
   */
  readonly storageClass: string;

  /**
   * Copies stored HTTP metadata onto a `Headers` instance.
   */
  readonly writeHttpMetadata: (headers: Headers) => void;

  /**
   * Optional HTTP metadata captured at write time.
   */
  httpMetadata?: R2HTTPMetadata;

  /**
   * Optional user-defined custom metadata captured at write time.
   */
  customMetadata?: Record<string, string>;
};

/**
 * Builds the plain metadata properties shared by `R2Object` and `R2ObjectBody`.
 */
function toObjectMetadata(key: string, stored: StoredObject): StoredObjectMetadata {
  const metadata: StoredObjectMetadata = {
    key,
    version: stored.etag,
    size: stored.bytes.byteLength,
    etag: stored.etag,
    httpEtag: `"${stored.etag}"`,
    checksums: { toJSON: () => ({}) },
    uploaded: stored.uploaded,
    storageClass: 'Standard',
    writeHttpMetadata: (headers: Headers) => {
      const {
        contentType,
        contentLanguage,
        contentDisposition,
        contentEncoding,
        cacheControl,
        cacheExpiry,
      } = stored.httpMetadata ?? {};
      for (const [name, value] of [
        ['Content-Type', contentType],
        ['Content-Language', contentLanguage],
        ['Content-Disposition', contentDisposition],
        ['Content-Encoding', contentEncoding],
        ['Cache-Control', cacheControl],
        ['Expires', cacheExpiry?.toUTCString()],
      ] as const) {
        if (value !== undefined) {
          headers.set(name, value);
        }
      }
    },
  };
  if (stored.httpMetadata !== undefined) {
    metadata.httpMetadata = stored.httpMetadata;
  }

  if (stored.customMetadata !== undefined) {
    metadata.customMetadata = stored.customMetadata;
  }

  return metadata;
}

/**
 * Builds the R2 object metadata view of a stored object.
 */
function toObject(key: string, stored: StoredObject): R2Object {
  return toObjectMetadata(key, stored);
}

/**
 * Builds the R2 object view with a readable body. The body can be read once, like R2's, and
 * `bodyUsed` reports whether it was.
 */
function toObjectBody(key: string, stored: StoredObject): R2ObjectBody {
  let response: Response | undefined;

  /**
   * Creates the one-shot response around the stored bytes on first use.
   */
  const source = () => (response ??= new Response(stored.bytes as BodyInit));

  const metadata = toObjectMetadata(key, stored);
  return {
    ...metadata,
    get body(): ReadableStream {
      return source().body ?? new ReadableStream();
    },
    get bodyUsed(): boolean {
      return response?.bodyUsed ?? false;
    },
    arrayBuffer: () => source().arrayBuffer(),
    bytes: () => source().bytes(),
    text: () => source().text(),
    json: <T>() => source().json<T>(),
    blob: () => source().blob(),
  };
}

/**
 * Normalises HTTP metadata, which R2 also accepts as request headers.
 */
function toHttpMetadata(
  metadata: R2HTTPMetadata | Headers | undefined,
): R2HTTPMetadata | undefined {
  if (!(metadata instanceof Headers)) {
    return metadata;
  }

  const result: R2HTTPMetadata = {};
  const fields = [
    ['contentType', 'Content-Type'],
    ['contentLanguage', 'Content-Language'],
    ['contentDisposition', 'Content-Disposition'],
    ['contentEncoding', 'Content-Encoding'],
    ['cacheControl', 'Cache-Control'],
  ] as const;
  for (const [field, header] of fields) {
    const value = metadata.get(header);
    if (value !== null) {
      result[field] = value;
    }
  }

  const expires = metadata.get('Expires');
  if (expires !== null) {
    result.cacheExpiry = new Date(expires);
  }

  return result;
}

/**
 * Reads every value type `R2Bucket.put` accepts into bytes.
 */
async function toBytes(value: Parameters<R2Bucket['put']>[1]): Promise<Uint8Array> {
  if (value === null) {
    return new Uint8Array();
  }

  if (typeof value === 'string') {
    return new TextEncoder().encode(value);
  }

  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value.slice(0));
  }

  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(
      value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength),
    );
  }

  return new Uint8Array(await new Response(value as BodyInit).arrayBuffer());
}

/**
 * 64-bit FNV-1a hash followed by the 64-bit byte length, as 32 hex digits (the shape of R2's MD5
 * etag). Deterministic and cheap; it only has to give equal content an equal etag and different
 * content a different one. It is not an MD5, so do not compare it with one.
 */
function contentHash(bytes: Uint8Array): string {
  let hash = FNV1A_OFFSET_BASIS_64;
  for (const byte of bytes) {
    hash = BigInt.asUintN(UINT64_BITS, (hash ^ BigInt(byte)) * FNV1A_PRIME_64);
  }

  return `${uint64Hex(hash)}${uint64Hex(BigInt(bytes.byteLength))}`;
}

/**
 * Formats a 64-bit value as zero-padded lowercase hex.
 */
function uint64Hex(value: bigint): string {
  return value.toString(16).padStart(HEX_DIGITS_PER_UINT64, '0');
}
