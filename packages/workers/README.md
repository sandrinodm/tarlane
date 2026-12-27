# @tarlane/workers

Request handling, background work and runtime setup shared by the dashboard and
both registry Workers.

```ts
import { IncomingRequest, readBodyText, runInBackground } from '@tarlane/workers';
import { Effect } from 'effect';

const handler = Effect.gen(function* () {
  const request = yield* IncomingRequest;
  const body = yield* readBodyText(request, 64 * 1024);
  yield* runInBackground(
    Effect.logInfo('body received').pipe(Effect.annotateLogs({ event: 'request.body.received' })),
  );
  return body.length;
});
```

An oversized body fails with `BodyTooLarge`, a broken stream with `BodyUnreadable`.

| Module                                               | Use it to                                                                        |
| ---------------------------------------------------- | -------------------------------------------------------------------------------- |
| [runtime](src/runtime.ts)                            | Build one managed runtime per Worker environment                                 |
| [request](src/request.ts)                            | Read the request and its log fields, and register `waitUntil` work               |
| [body](src/body.ts)                                  | Read a request body up to a byte limit                                           |
| [config](src/config.ts)                              | Parse Worker variables with safe fallbacks                                       |
| [maintenance](src/maintenance.ts)                    | Run scheduled steps so that one failure doesn't stop the next                    |
| [`@tarlane/workers/defaults`](src/defaults.ts)       | Share Worker limits, session lifetimes and the compatibility date                |
| [`@tarlane/workers/http-server`](src/http-server.ts) | Pass responses to Effect HTTP without buffering, and handle HEAD                 |
| [`@tarlane/workers/test`](src/test/clock.ts)         | Fix the clock with `layerFixedClock`. Use `TestClock` when time needs to advance |

The [npm registry layer](../../apps/npm-registry/src/runtime/layer.ts) shows how an app
supplies its database, bucket and configuration bindings.
