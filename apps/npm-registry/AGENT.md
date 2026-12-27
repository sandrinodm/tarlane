# NPM Registry Agent Instructions

All implementation work in this package must conform to the npm Registry API
reference unless a task explicitly documents a deliberate compatibility
exception.

Local OpenAPI reference:

- `reference/npm-registry-api.openapi.json`

Public reference:

- <https://api-docs.npmjs.com/>

Important notes for future agents:

- Treat the npm Registry API as the source of truth for route paths, HTTP
  methods, status codes, request schemas, response schemas, token types, and
  authentication behavior.
- Use the local OpenAPI JSON first when implementing or reviewing endpoint
  compatibility. If it conflicts with the live documentation, verify the live
  behavior and update the local reference in the same change.
- Before adding or changing a registry endpoint, compare the intended behavior
  against the npm Registry API reference and note any intentional deviation in
  the route documentation and tests.
- Prefer npm-compatible route shapes over internal convenience routes when the
  npm CLI or common package tooling will call the endpoint directly.
- Use Effect SQL and D1 row schemas through the `Database` service from
  `@tarlane/db/d1`. Raw D1 statements are acceptable in migrations, tests, and
  local operational scripts only.
- Write domain and route logic as Effect programs (`Effect.fn`) over the
  services in `src/runtime/layer.ts`; never read `env` directly. Settings come
  from `RegistryConfig`, R2 from `ObjectStorage`, upstream HTTP (also used
  for hook deliveries, with SSRF protection) from `UpstreamHttp`, download
  events from `DownloadEvents`, and the request from `IncomingRequest`.
- Authorize package writes with `canPerformPackageAction` and the matching
  action (`publish`, `stage`, `dist_tag`, `manage`) so trusted publishing
  sessions stay limited to what their trusted publisher grants; authorize
  reads with `authorizePackageRead`.
- Never take registry-owned manifest fields (`dist` digests, signatures,
  attestations, `_npmUser`, `hasInstallScript`) from client input.
- Do not write D1 rows on hot read paths such as installs; record downloads
  through `DownloadEvents`.
- Fail with `RegistryError` for every client-visible outcome so `respond`
  renders the npm error envelope; infrastructure errors become 500s.
- Preserve the existing route organization pattern:
  - one folder per resource under `src/routes`
  - `index.ts` for the handler effects, which fail with `RegistryError`
  - `api.ts` for the `HttpApiGroup` definition (declare the OpenAPI details with
    `operationDocs`) and `http.ts` for its handlers, adapted by `respond`
  - `contract.ts` for the Effect schemas of the request and response bodies
  - colocated `index.spec.ts` for route tests
- Specs run effects with the helpers in `src/test/run.ts`.
- Do not implement behavior only because it is convenient for this registry if
  it conflicts with npm client expectations. Add compatibility first, then add
  clearly named admin-only extensions where useful.
