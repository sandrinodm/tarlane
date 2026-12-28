import { ObjectStorage, StorageError } from '@tarlane/storage';
import { Effect, Layer } from 'effect';

/**
 * Throws when a spec invokes a `D1Database` binding method without providing a D1 runtime.
 */
function unusedD1Binding(): never {
  throw new Error('D1Database binding is not available in this test environment');
}

/**
 * Throws when a spec invokes an `R2Bucket` binding method without providing an override.
 */
function unusedR2Binding(): never {
  throw new Error('R2Bucket binding is not available in this test environment');
}

/**
 * Stub D1 binding for tests whose handlers use the SQLite fixture instead of D1 directly.
 */
export function createUnusedD1(): D1Database {
  const legacyDump = { dump: unusedD1Binding };
  return {
    prepare: unusedD1Binding,
    batch: unusedD1Binding,
    exec: unusedD1Binding,
    withSession: unusedD1Binding,
    ...legacyDump,
  };
}

/**
 * Stub R2 bucket for tests that override selected methods or use the memory layer instead.
 */
export function createUnusedR2(overrides: Partial<R2Bucket> = {}): R2Bucket {
  return {
    head: unusedR2Binding,
    get: unusedR2Binding,
    put: unusedR2Binding,
    createMultipartUpload: unusedR2Binding,
    resumeMultipartUpload: unusedR2Binding,
    delete: unusedR2Binding,
    list: unusedR2Binding,
    ...overrides,
  };
}

/**
 * Plain metadata shape matching `R2Object` without class-prototype spread restrictions.
 */
type TestR2ObjectMetadata = {
  /**
   * Object key within the bucket.
   */
  readonly key: string;

  /**
   * Synthetic object version string.
   */
  readonly version: string;

  /**
   * Object byte length.
   */
  readonly size: number;

  /**
   * Synthetic entity tag.
   */
  readonly etag: string;

  /**
   * Quoted HTTP entity tag.
   */
  readonly httpEtag: string;

  /**
   * Synthetic checksums container.
   */
  readonly checksums: R2Checksums;

  /**
   * Synthetic upload timestamp.
   */
  readonly uploaded: Date;

  /**
   * Synthetic storage class.
   */
  readonly storageClass: string;

  /**
   * Writes HTTP metadata headers for the object.
   */
  readonly writeHttpMetadata: (headers: Headers) => void;

  /**
   * Optional HTTP metadata attached to the object.
   */
  httpMetadata?: R2HTTPMetadata;
};

/**
 * Builds plain metadata fields shared by {@link makeTestR2Object} and {@link makeTestR2ObjectBody}.
 */
function makeTestR2ObjectMetadata(
  key: string,
  size = 0,
  contentType?: string,
): TestR2ObjectMetadata {
  const metadata: TestR2ObjectMetadata = {
    key,
    version: '1',
    size,
    etag: 'test-etag',
    httpEtag: '"test-etag"',
    checksums: { toJSON: () => ({}) },
    uploaded: new Date(0),
    storageClass: 'Standard',
    writeHttpMetadata: (headers: Headers) => {
      if (contentType !== undefined) {
        headers.set('Content-Type', contentType);
      }
    },
  };
  if (contentType !== undefined) {
    metadata.httpMetadata = { contentType };
  }

  return metadata;
}

/**
 * Builds a minimal `R2Object` metadata value for object storage specs.
 */
export function makeTestR2Object(key: string, size = 0, contentType?: string): R2Object {
  return makeTestR2ObjectMetadata(key, size, contentType);
}

/**
 * Converts a string, `ArrayBuffer`, or `Uint8Array` into a standalone byte array.
 */
function bodyToBytes(body: string | Uint8Array | ArrayBuffer): Uint8Array<ArrayBuffer> {
  if (typeof body === 'string') {
    return new TextEncoder().encode(body);
  }

  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body.slice(0));
  }

  return body.slice();
}

/**
 * Builds an `R2ObjectBody` backed by a `Response` for object storage specs.
 */
export function makeTestR2ObjectBody(
  key: string,
  body: string | Uint8Array | ArrayBuffer,
  contentType?: string,
): R2ObjectBody {
  const bytes = bodyToBytes(body);
  let response: Response | undefined;

  /**
   * Lazily constructs the one-shot `Response` around the object bytes.
   */
  const source = () => (response ??= new Response(bytes.slice()));
  const metadata = makeTestR2ObjectMetadata(key, bytes.byteLength, contentType);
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
 * Builds a typed `ObjectStorage` test layer whose operations can be selectively overridden without
 * casting partial `R2Bucket` mocks.
 */
export function layerTestObjectStorage(
  overrides: Partial<ObjectStorage['Service']> = {},
): Layer.Layer<ObjectStorage> {
  return Layer.succeed(
    ObjectStorage,
    ObjectStorage.of({
      get: () => Effect.succeed(null),
      head: () => Effect.succeed(null),
      put: (key) => Effect.succeed(makeTestR2Object(key)),
      delete: () => Effect.void,
      deleteQuietly: () => Effect.void,
      list: () => Effect.succeed({ objects: [], delimitedPrefixes: [], truncated: false }),
      createMultipartUpload: (key) =>
        Effect.fail(new StorageError({ operation: 'createMultipartUpload', key, cause: 'unused' })),
      resumeMultipartUpload: () => {
        throw new Error('resumeMultipartUpload is not implemented in layerTestObjectStorage');
      },
      use: (operation, key) => Effect.fail(new StorageError({ operation, key, cause: 'unused' })),
      ...overrides,
    }),
  );
}
