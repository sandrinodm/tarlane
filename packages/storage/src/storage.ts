import { Context, Effect, Layer, Schema } from 'effect';

/**
 * Raised when an R2 operation rejects.
 */
export class StorageError extends Schema.TaggedError<StorageError>()('StorageError', {
  /**
   * Short label for the failed R2 operation, used in logs and spans.
   */
  operation: Schema.String,

  /**
   * Object key or upload identifier involved in the failure.
   */
  key: Schema.String,

  /**
   * Underlying R2 failure.
   */
  cause: Schema.Defect(),
}) {}

/**
 * R2 options without `onlyIf`. R2 answers a failed precondition with an object that has no body
 * (`get`) or with null (`put`), which the result types of {@link ObjectStorage} do not show. Make a
 * conditional call through `ObjectStorage.use`.
 */
type Unconditional<Options> = Omit<Options, 'onlyIf'> & {
  /**
   * Not supported here.
   */
  readonly onlyIf?: never;
};

/**
 * R2 object storage for registry artifacts.
 *
 * Each method mirrors the R2 binding but returns an Effect so storage failures are typed instead of
 * thrown.
 */
export class ObjectStorage extends Context.Service<
  ObjectStorage,
  {
    /**
     * Reads an object body and metadata, or null when the key does not exist.
     */
    readonly get: (
      key: string,
      options?: Unconditional<R2GetOptions>,
    ) => Effect.Effect<R2ObjectBody | null, StorageError>;

    /**
     * Reads object metadata without the body, or null when the key does not exist.
     */
    readonly head: (key: string) => Effect.Effect<R2Object | null, StorageError>;

    /**
     * Writes an object and returns its stored metadata.
     */
    readonly put: (
      key: string,
      value: Parameters<R2Bucket['put']>[1],
      options?: Unconditional<R2PutOptions>,
    ) => Effect.Effect<R2Object, StorageError>;

    /**
     * Deletes one or more objects in a single R2 call, which accepts at most 1,000 keys.
     */
    readonly delete: (keys: string | Array<string>) => Effect.Effect<void, StorageError>;

    /**
     * Deletes objects without failing, for best-effort cleanup paths. Keys go out in batches of
     * {@link R2_DELETE_BATCH_KEYS}; a batch R2 refuses is retried once and then deleted key by key,
     * so one failure costs at most the keys that fail on their own.
     */
    readonly deleteQuietly: (keys: ReadonlyArray<string>) => Effect.Effect<void>;

    /**
     * Lists objects under a prefix.
     */
    readonly list: (options?: R2ListOptions) => Effect.Effect<R2Objects, StorageError>;

    /**
     * Starts a multipart upload for a large object.
     */
    readonly createMultipartUpload: (
      key: string,
      options?: R2MultipartOptions,
    ) => Effect.Effect<R2MultipartUpload, StorageError>;

    /**
     * Reattaches to an existing multipart upload by its upload id.
     */
    readonly resumeMultipartUpload: (key: string, uploadId: string) => R2MultipartUpload;

    /**
     * Runs an arbitrary R2 call, such as a conditional read or write, and maps rejections to
     * `StorageError`.
     */
    readonly use: <A>(
      operation: string,
      key: string,
      run: (bucket: R2Bucket) => PromiseLike<A>,
    ) => Effect.Effect<A, StorageError>;
  }
>()('@tarlane/storage/ObjectStorage') {
  /**
   * Builds the service from a Worker R2 binding.
   */
  static layer(bucket: R2Bucket): Layer.Layer<ObjectStorage> {
    return Layer.succeed(ObjectStorage, makeObjectStorage(bucket));
  }
}

/**
 * How many keys of a batched delete a failure names.
 */
const DELETE_LABEL_SAMPLE = 3;

/**
 * Labels a delete for its `StorageError`: the key itself, every key of a short batch, or the count
 * and the first few keys of a long one. A batch can hold a thousand keys, and the label ends up in
 * log lines.
 */
function deleteLabel(keys: string | ReadonlyArray<string>): string {
  if (typeof keys === 'string') {
    return keys;
  }

  if (keys.length <= DELETE_LABEL_SAMPLE) {
    return keys.join(',');
  }

  return `${keys.length} keys: ${keys.slice(0, DELETE_LABEL_SAMPLE).join(',')},...`;
}

/**
 * Most keys one R2 `delete` call accepts.
 */
const R2_DELETE_BATCH_KEYS = 1000;

/**
 * How many batched deletes `deleteQuietly` runs at once.
 */
const DELETE_CONCURRENCY = 2;

/**
 * How many single-key deletes `deleteQuietly` runs at once for a batch that R2 refused twice.
 */
export const DELETE_FALLBACK_CONCURRENCY = 6;

/**
 * Splits keys into batches of at most {@link R2_DELETE_BATCH_KEYS}.
 */
function deleteBatches(keys: ReadonlyArray<string>): Array<Array<string>> {
  const batches: Array<Array<string>> = [];
  for (let index = 0; index < keys.length; index += R2_DELETE_BATCH_KEYS) {
    batches.push(keys.slice(index, index + R2_DELETE_BATCH_KEYS));
  }

  return batches;
}

/**
 * Creates the ObjectStorage service around an R2 bucket binding.
 */
export function makeObjectStorage(bucket: R2Bucket): ObjectStorage['Service'] {
  /**
   * Runs one R2 call, mapping rejections to `StorageError` and tracing it.
   */
  const use = <A>(operation: string, key: string, run: (bucket: R2Bucket) => PromiseLike<A>) =>
    Effect.tryPromise({
      try: () => Promise.resolve(run(bucket)),
      catch: (cause) => new StorageError({ operation, key, cause }),
    }).pipe(Effect.withSpan(`ObjectStorage.${operation}`));
  return ObjectStorage.of({
    get: (key, options) =>
      use('get', key, (r2) => (options === undefined ? r2.get(key) : r2.get(key, options))),
    head: (key) => use('head', key, (r2) => r2.head(key)),
    put: (key, value, options) => use('put', key, (r2) => r2.put(key, value, options)),
    delete: (keys) => use('delete', deleteLabel(keys), (r2) => r2.delete(keys)).pipe(Effect.asVoid),
    // A refused batch is retried once, then deleted key by key, so one bad key
    // or a transient failure never drops the other keys of its batch.
    deleteQuietly: (keys) =>
      Effect.forEach(
        deleteBatches(keys),
        (batch) =>
          use('delete', deleteLabel(batch), (r2) => r2.delete(batch)).pipe(
            Effect.retry({ times: 1 }),
            Effect.catch(() =>
              Effect.forEach(
                batch,
                (key) => use('delete', key, (r2) => r2.delete(key)).pipe(Effect.ignore),
                {
                  concurrency: DELETE_FALLBACK_CONCURRENCY,
                  discard: true,
                },
              ),
            ),
          ),
        { concurrency: DELETE_CONCURRENCY, discard: true },
      ),
    list: (options) => use('list', options?.prefix ?? '', (r2) => r2.list(options)),
    createMultipartUpload: (key, options) =>
      use('createMultipartUpload', key, (r2) => r2.createMultipartUpload(key, options)),
    resumeMultipartUpload: (key, uploadId) => bucket.resumeMultipartUpload(key, uploadId),
    use,
  });
}
