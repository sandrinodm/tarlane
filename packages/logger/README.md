# @tarlane/logger

Structured JSON logs for the Workers, built on YieldKit Logger, with registry
credentials redacted. Provide `workerLogger` in the runtime layer and give each
event a stable name.

```ts
import { workerLogger } from '@tarlane/logger';
import { Effect } from 'effect';

const logUpstreamFailure = (status: number) =>
  Effect.logWarning('upstream request failed').pipe(
    Effect.annotateLogs({ event: 'upstream.request.failed', status }),
  );

const program = logUpstreamFailure(502).pipe(
  Effect.provide(workerLogger('@tarlane/npm-registry', 'info')),
);
```

## Trace a request

1. Filter `service` by `@tarlane/web`, `@tarlane/npm-registry` or `@tarlane/docker-registry`.
2. Filter `annotations.event` by the event name. For the example above, check
   `annotations.status` for the upstream status.
3. Follow `traceId` and `spanId` when present. Failures can include an `error`
   summary and a rendered `cause` alongside the string `level` and `message`.

Set `LOG_LEVEL` before deployment. The default is `info`. The other levels
are `trace`, `debug`, `warn`, `error`, `fatal` and `none`. Warnings and
higher go to `console.error`. Other records go to `console.log`.

## Redaction

Keep request bodies, raw URLs, credentials and SQL parameters out of messages.
The logger masks sensitive fields, including OAuth state and D1 parameters,
and scrubs recognizable registry credentials from text. It cannot recognize
arbitrary secrets embedded in prose.

## Tests and scripts

`testLogger(service)` from [`@tarlane/logger/testing`](src/testing.ts) captures redacted records
in memory. Provide its `layer` and assert on `records`.

Node scripts use `scriptLoggerFor(service)` from [`@tarlane/logger/node`](src/node.ts) for
synchronous callbacks. YieldKit reads the process logging settings once per
runtime. Keep this entry point out of Worker bundles.
