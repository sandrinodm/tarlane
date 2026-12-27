/**
 * Miniflare reports an uncaught IPC disconnect when an aborted stream reaches R2, even if the
 * Worker catches the rejection. For tiny interruption fixtures, read on this side of the IPC
 * boundary. Preserve the stream error and let real R2 store any completed write so a late or
 * partial commit still fails the test. Use the native binding to retest emulator upgrades.
 */
export function bucketForInterruptedWrites(bucket: R2Bucket): R2Bucket {
  if (process.env.TARLANE_NATIVE_R2_ABORT === '1') {
    return bucket;
  }

  /**
   * Conditional writes can return null.
   */
  function put(
    key: string,
    value: Parameters<R2Bucket['put']>[1],
    options: R2PutOptions & { onlyIf: R2Conditional | Headers },
  ): Promise<R2Object | null>;
  /**
   * Unconditional writes return the stored object.
   */
  function put(...args: Parameters<R2Bucket['put']>): Promise<R2Object>;
  /**
   * Keep interrupted streams inside the test isolate.
   */
  async function put(
    ...[key, value, options]: Parameters<R2Bucket['put']>
  ): Promise<R2Object | null> {
    const body = value instanceof ReadableStream ? await new Response(value).arrayBuffer() : value;
    return bucket.put(key, body, options);
  }

  return {
    put,
    head: bucket.head.bind(bucket),
    get: bucket.get.bind(bucket),
    list: bucket.list.bind(bucket),
    delete: bucket.delete.bind(bucket),
    createMultipartUpload: bucket.createMultipartUpload.bind(bucket),
    resumeMultipartUpload: bucket.resumeMultipartUpload.bind(bucket),
  };
}
