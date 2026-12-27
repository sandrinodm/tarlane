# @tarlane/storage

[ObjectStorage](src/storage.ts) is the Effect service that all three Workers
use to read and write R2. Provide `ObjectStorage.layer(env.BUCKET)` in the Worker runtime.

```ts
import { ObjectStorage } from '@tarlane/storage';
import { Effect } from 'effect';

export const objectSize = Effect.fn('Artifacts.objectSize')(function* (key: string) {
  const storage = yield* ObjectStorage;
  const object = yield* storage.head(key);
  return object?.size ?? null;
});
```

`head` reads metadata without downloading the body. Both `head` and `get`
return `null` for a missing object. A rejected R2 call fails with a
`StorageError` that identifies the operation and key.

Use `delete` when a caller must know about failures. It makes one R2 call, so
pass at most 1,000 keys. For best-effort cleanup, `deleteQuietly` takes any
number of keys, retries a failed batch and then tries individual keys.

`get` and `put` don't accept `onlyIf`. Make a conditional call through
`storage.use`, which passes you the bucket and maps a rejection to `StorageError`.

## Test without a live bucket

[`@tarlane/storage/test`](src/test/index.ts) exports `layerMemoryObjectStorage`
for in-memory reads, writes and listings. The [storage tests](src/test/storage.spec.ts)
show which options it supports. Use `bucketForInterruptedWrites` with a test
bucket to exercise interrupted uploads.
