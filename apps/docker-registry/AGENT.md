# Docker Registry Agent Instructions

All implementation work in this package must conform to the Docker Distribution
HTTP API v2 and OCI image-spec behavior unless a task explicitly documents a
compatibility exception.

Local reference material:

- `reference/docker-registry-api.openapi.json`

Important notes for future agents:

- Keep Docker protocol routes rooted at `/v2/`; Docker clients do not tolerate
  dashboard-style path prefixes.
- Preserve Docker response headers, especially
  `Docker-Distribution-Api-Version` and `Docker-Content-Digest`.
- Treat upload sessions as durable R2 plus D1 state. Do not buffer full image
  layers in Worker memory.
- Keep production D1 access behind the `Database` service from
  `@tarlane/db/d1`; prefer Effect SQL queries for new code.
- Write domain and route logic as Effect programs over the services in
  `src/runtime/layer.ts`; settings come from `DockerConfig`, never from `env`.
- Fail with `DockerRegistryError` for every client-visible outcome so routes
  render the Docker `errors` envelope; infrastructure errors become `UNKNOWN`.
- Prefer one folder per route group under `src/routes`, with colocated tests.
  A group exports a `DockerRoute` matcher (`src/runtime/http.ts`): a function
  of the HTTP method and the raw, percent-encoded pathname that returns the
  handler effect, or `null` when the group does not own the request. Match
  exact strings or the helpers in `src/routes/path.ts`; never decode or
  normalize the path, because the auth gate and the handlers must agree on
  which route a request reaches. Register the matcher in the route table in
  `src/app.ts`; order matters, the first handler that returns a response wins.
- The edge is `dockerHttpApp` in `src/runtime/http.ts`, turned into a fetch
  handler by `HttpEffect.toWebHandlerWith`. Use `serverResponse` to expose
  response metadata to Effect and pass native streams to Workers. Preserve
  client interruption through error handling. Keep three rules at the edge:
  no fiber outlives its request except through `runInBackground`; layer
  construction does no I/O and forks nothing; memoize only per request
  (`RequestAuth`), never in an isolate-scoped layer.
- The OpenAPI document is written by hand in `src/openapi`; adding a route
  means adding its operation there and re-running `pnpm openapi:generate` from the root.
