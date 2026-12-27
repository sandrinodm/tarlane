# @tarlane/crypto

Effect services over Web Crypto. [Ids](src/ids.ts) creates UUIDs and random
bytes. [Hashing](src/hashing.ts) covers digests, HMAC-SHA-256 and constant-time
comparison. Provide `Ids.layer` and `Hashing.layer` in the Worker runtime.

```ts
import { Ids } from '@tarlane/crypto';
import { Effect } from 'effect';

const nextId = Effect.gen(function* () {
  const ids = yield* Ids;
  return yield* ids.uuid;
});

const deterministicId = nextId.pipe(Effect.provide(Ids.layerTest));
```

Each fresh test layer starts at `00000000-0000-4000-8000-000000000001`.
UUIDs and random byte requests advance the same counter. See the
[ID tests](src/ids.spec.ts) for examples.

Use `Hashing.digestHex` when the consumer needs lowercase hex and
`Hashing.digest` when it needs bytes. `toHex` encodes bytes you already have. For registry token generation and
verification, start with [credentials](../credentials/README.md).
