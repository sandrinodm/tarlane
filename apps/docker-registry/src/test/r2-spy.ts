import type { Env } from '../env.ts';

/**
 * Environment whose R2 binding records the calls made through it.
 */
export type R2SpyEnv = {
  /**
   * Environment to run effects with.
   */
  env: Env;

  /**
   * Number of keys in every `delete` call, in call order.
   */
  deleteCalls: Array<number>;

  /**
   * Keys of every `put` call, in call order.
   */
  putKeys: Array<string>;
};

/**
 * Reads a stream body one chunk at a time, waiting for `onChunk` after each chunk, and returns the
 * whole body as a blob.
 */
async function readPacedBody(
  stream: ReadableStream,
  onChunk: (bytes: number) => Promise<void>,
): Promise<Blob> {
  const reader = stream.getReader();
  const parts: Array<Uint8Array> = [];
  /**
   * Reads the next stream chunk and waits for `onChunk` before continuing.
   */
  const readNext = (): Promise<void> =>
    reader.read().then(async (next) => {
      if (next.done) {
        return;
      }

      const raw: unknown = next.value;
      if (raw instanceof Uint8Array) {
        parts.push(raw);
        await onChunk(raw.byteLength);
      }

      return readNext();
    });
  await readNext();
  return new Blob(parts);
}

/**
 * Overrides supported by {@link overrideR2}.
 */
export type R2Overrides = {
  /**
   * Optional override for `head`.
   */
  readonly head?: R2Bucket['head'];

  /**
   * Optional override for `get`.
   */
  readonly get?: R2Bucket['get'];

  /**
   * Optional override for `put`.
   */
  readonly put?: (
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    options?: R2PutOptions,
  ) => Promise<R2Object | null>;

  /**
   * Optional override for `createMultipartUpload`.
   */
  readonly createMultipartUpload?: R2Bucket['createMultipartUpload'];

  /**
   * Optional override for `resumeMultipartUpload`.
   */
  readonly resumeMultipartUpload?: R2Bucket['resumeMultipartUpload'];

  /**
   * Optional override for `delete`.
   */
  readonly delete?: R2Bucket['delete'];

  /**
   * Optional override for `list`.
   */
  readonly list?: R2Bucket['list'];

  /**
   * Optional observer called once on every R2 bucket method invocation.
   */
  readonly onCall?: () => void;
};

/**
 * Sets an `R2Object`'s `uploaded` timestamp without spreading the class instance.
 */
export function withUploadedDate(object: R2Object, uploaded: Date): R2Object {
  Object.defineProperty(object, 'uploaded', {
    value: uploaded,
    configurable: true,
    enumerable: true,
  });
  return object;
}

/**
 * Wraps an `R2Bucket` with typed method overrides while forwarding all other methods to `base`.
 */
export function overrideR2(base: R2Bucket, overrides: R2Overrides): R2Bucket {
  /**
   * Delegates `put` to the configured override or base bucket while notifying `onCall`.
   */
  function put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    putOptions?: R2PutOptions & { onlyIf: R2Conditional | Headers },
  ): Promise<R2Object | null>;
  /**
   * Unconditional writes return the stored object.
   */
  function put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    putOptions?: R2PutOptions,
  ): Promise<R2Object>;
  /**
   * Delegates `put` to the configured override or base bucket while notifying `onCall`.
   */
  function put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    putOptions?: R2PutOptions,
  ): Promise<R2Object | null> {
    overrides.onCall?.();
    if (overrides.put !== undefined) {
      return overrides.put(key, value, putOptions);
    }

    return base.put(key, value, putOptions);
  }

  /**
   * Delegates `get` to the configured override or base bucket while notifying `onCall`.
   */
  function get(
    key: string,
    getOptions: R2GetOptions & { onlyIf: R2Conditional | Headers },
  ): Promise<R2ObjectBody | R2Object | null>;
  /**
   * An unconditional read returns the body or null for a missing object.
   */
  function get(key: string, getOptions?: R2GetOptions): Promise<R2ObjectBody | null>;
  /**
   * Delegates `get` to the configured override or base bucket while notifying `onCall`.
   */
  function get(key: string, getOptions?: R2GetOptions): Promise<R2ObjectBody | R2Object | null> {
    overrides.onCall?.();
    if (overrides.get !== undefined) {
      return overrides.get(key, getOptions);
    }

    return base.get(key, getOptions);
  }

  return {
    head: (key) => {
      overrides.onCall?.();
      return overrides.head === undefined ? base.head(key) : overrides.head(key);
    },
    get,
    put,
    createMultipartUpload: (key, multipartOptions) => {
      overrides.onCall?.();
      return overrides.createMultipartUpload === undefined
        ? base.createMultipartUpload(key, multipartOptions)
        : overrides.createMultipartUpload(key, multipartOptions);
    },
    resumeMultipartUpload: (key, uploadId) => {
      overrides.onCall?.();
      return overrides.resumeMultipartUpload === undefined
        ? base.resumeMultipartUpload(key, uploadId)
        : overrides.resumeMultipartUpload(key, uploadId);
    },
    delete: (keys) => {
      overrides.onCall?.();
      return overrides.delete === undefined ? base.delete(keys) : overrides.delete(keys);
    },
    list: (listOptions) => {
      overrides.onCall?.();
      return overrides.list === undefined ? base.list(listOptions) : overrides.list(listOptions);
    },
  };
}

/**
 * Wraps `env.BUCKET` so `delete` and `put` calls are recorded. The calls still reach the real
 * bucket, so the objects it holds can be inspected afterwards.
 *
 * `failPut` makes `put` reject for keys it matches, after consuming nothing, which models an R2
 * outage.
 */
export function spyOnR2(
  env: Env,
  options: {
    failPut?: (key: string) => boolean;
    /**
     * Makes `delete` reject, without deleting, for calls it matches. Models a transient R2 outage.
     */
    failDelete?: (keys: Array<string>) => boolean;
    /**
     * Makes `put` read a stream body itself, one chunk at a time, calling this with the chunk's
     * size (and waiting for it) after each chunk. Models a slow R2 write.
     */
    slowPut?: { match: (key: string) => boolean; onChunk: (bytes: number) => Promise<void> };
  } = {},
): R2SpyEnv {
  const deleteCalls: Array<number> = [];
  const putKeys: Array<string> = [];

  /**
   * Intercepts `BUCKET.put`, recording the key and applying optional failure or pacing hooks.
   */
  function put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    putOptions?: R2PutOptions & { onlyIf: R2Conditional | Headers },
  ): Promise<R2Object | null>;
  /**
   * Record an unconditional write and return the stored object.
   */
  function put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    putOptions?: R2PutOptions,
  ): Promise<R2Object>;
  /**
   * Intercepts `BUCKET.put`, recording the key and applying optional failure or pacing hooks.
   */
  function put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    putOptions?: R2PutOptions,
  ): Promise<R2Object | null> {
    putKeys.push(key);
    if (options.failPut?.(key) === true) {
      return Promise.reject(new Error(`injected R2 put failure for ${key}`));
    }

    const slow = options.slowPut;
    if (slow?.match(key) === true && value instanceof ReadableStream) {
      return (async () => {
        const blob = await readPacedBody(value, (bytes) => slow.onChunk(bytes));
        return env.BUCKET.put(key, blob, putOptions);
      })();
    }

    return env.BUCKET.put(key, value, putOptions);
  }

  const bucket: R2Bucket = {
    head: (key) => env.BUCKET.head(key),
    get: env.BUCKET.get.bind(env.BUCKET),
    put,
    createMultipartUpload: (key, multipartOptions) =>
      env.BUCKET.createMultipartUpload(key, multipartOptions),
    resumeMultipartUpload: (key, uploadId) => env.BUCKET.resumeMultipartUpload(key, uploadId),
    delete: (keys) => {
      deleteCalls.push(Array.isArray(keys) ? keys.length : 1);
      if (options.failDelete?.(Array.isArray(keys) ? keys : [keys]) === true) {
        return Promise.reject(new Error('injected R2 delete failure'));
      }

      return env.BUCKET.delete(keys);
    },
    list: (listOptions) => env.BUCKET.list(listOptions),
  };
  return { env: { ...env, BUCKET: bucket }, deleteCalls, putKeys };
}
