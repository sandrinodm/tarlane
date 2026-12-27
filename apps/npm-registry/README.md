# @tarlane/npm-registry

This Worker handles npm installs, publishing and CI token exchanges. D1 stores
package metadata and grants. R2 holds tarballs, READMEs and provenance bundles.

## Check a running registry

Start the [local stack](../../README.md#local-development) and create an npm
token in the dashboard. Set `NPM_REGISTRY` to the printed npm URL without a
trailing slash and `TARLANE_NPM_TOKEN` to the token.

```sh
curl -fsS -H "Authorization: Bearer $TARLANE_NPM_TOKEN" "$NPM_REGISTRY/-/ping"
curl -fsS -H "Authorization: Bearer $TARLANE_NPM_TOKEN" "$NPM_REGISTRY/-/whoami"
```

The first request checks connectivity and authentication. The second identifies
the token. If either fails, start with [troubleshooting](#troubleshooting).
For a publish and install, follow the [npm examples](../../examples/README.md).

| Task                                    | Where to start                                                                       |
| --------------------------------------- | ------------------------------------------------------------------------------------ |
| Explain a denied request                | [Authentication and authorization](#authentication-and-authorization)                |
| Connect a CI job                        | [Trusted publishing](#trusted-publishing) or [OIDC installs](#oidc-installs)         |
| Diagnose rejected metadata or a tarball | [Publishing details](#publishing-details)                                            |
| Trace a missing dependency              | [Upstream reads](#upstream-reads) and [search](#search-details)                      |
| Change an endpoint                      | [Request flow](#architecture), [route index](#current-scope) and [testing](#testing) |

## Architecture

1. [The Worker](src/index.ts) passes each request to a [web handler](src/api/web-handler.ts)
   built once per isolate. [Middleware](src/api/middleware.ts) builds request
   authentication and runs the [registry gate](src/api/gate.ts) before routing.
2. [RegistryApi](src/api/api.ts) groups the [routes](src/routes). For example,
   the [package API](src/routes/packages/api.ts) defines the HTTP contract,
   [its HTTP layer](src/routes/packages/http.ts) attaches handlers, and
   [package operations](src/packages) perform the reads and writes.
3. [Runtime services](src/runtime/layer.ts) supply D1, R2, configuration,
   guarded upstream requests and download analytics. [The response adapter](src/api/respond.ts)
   maps Effect results to HTTP. Tarballs stream from R2.
4. Successful writes trigger [hook delivery](#hook-delivery) in the background.
   The scheduled handler also processes pending deliveries and cleanup.

## Authentication and authorization

By default, even ping, docs and public package reads require authentication.
Supply a bearer token or use the token as the password in a Basic header.
Only the two OIDC exchanges accept a provider identity token instead.

The registry checks the token once per request, including revocation, expiry
and any CIDR restrictions on `CF-Connecting-IP`. A malformed allowlist denies
access. After that, the route checks its own grants.

| Credential              | Access                                                                                                         |
| ----------------------- | -------------------------------------------------------------------------------------------------------------- |
| Read-only token         | Reads within its grants. Cannot publish or change visibility.                                                  |
| Member automation token | Both the token scope and the member's current package or organization role must allow the write.               |
| Administrator token     | Can manage all packages subject to token restrictions and publish policy.                                      |
| Publish `oidc_session`  | Read plus the allowed `publish`, `stage` and `dist_tag` actions on the target package. No `manage` permission. |
| Install `oidc_session`  | Read-only access to the matching workload grants.                                                              |

A member's maintainer or owner grant covers a package or its organization's
scope, including future packages. Removal takes effect on the next request.
Look for `missing_publish_grant` in `npm.package.publish.denied`.
Changing publish policy or managing trusted publishers requires owner or
administrator access.

### Visibility and publish policy

Unscoped packages default to public visibility and scoped packages to private.
A member-owned token cannot create a public package. For staged versions the
registry checks the token that staged the version. An administrator with publish
access can make a package public. A maintainer with publish access can make it private.
A trusted publishing session cannot, so its publish with `access: restricted` of a
public package returns `403`. Staging such a version is allowed, because the approver decides.

With `mfa=publish`, use trusted publishing or stage the version for approval
by a different administrator token. `mfa=automation` also permits direct
automation-token publishes. When `PRIVATE_NOT_FOUND_MODE=hide`, a private
package the caller cannot read returns `404`.

## Trusted publishing

During `npm publish`, the CLI exchanges the CI job's identity token for a
one-hour package token. Start with the [CI examples](https://sandrinodm.github.io/tarlane/npm/ci-cd-examples/)
and the [provider adapters](../../packages/trusted-publishing/README.md).

A trusted publisher is a workload (a machine identity created in the dashboard,
or by `npm trust`) with a publish grant on the package or on its organization.
Workloads store the audience configured in `OIDC_AUDIENCE` when they are
created, normally `npm:<registry-host>`. For example, a registry hosted
at `https://npm.tarlane.example.com` should use
`npm:npm.tarlane.example.com`.

### Configure the job

- GitHub Actions publish jobs need `permissions.id-token: write`.
- GitLab CI/CD publish jobs should expose the registry audience token as
  `NPM_ID_TOKEN`.
- GitLab CI/CD jobs using `npm publish --provenance` also need
  `SIGSTORE_ID_TOKEN` with the `sigstore` audience.
- CircleCI jobs export `NPM_ID_TOKEN` from
  `circleci run oidc get --claims '{"aud":"npm:<registry-host>"}'`.

### Exchange a provider token

The [exchange handler](src/oidc/exchange.ts) checks the following before
issuing a token.

- The target package exists.
- The token issuer is supported.
- The token audience matches `OIDC_AUDIENCE`.
- The token is an ES256 or RS256 compact JWT of at most 8 KiB with a header free of `crit` and `b64`, and its signature verifies with the provider's key from discovery and JWKS (RSA keys of at least 2048 bits).
- The token matches at least one enabled workload holding a publish grant on
  the package, directly or through its active organization. Vercel workloads
  never publish.
- The provider `jti`, when present, has not already been consumed for this package (a token can be exchanged once per package, never twice for the same one).

Supported providers are GitHub Actions, GitLab CI/CD, and CircleCI. GitHub and
GitLab require a `jti` for replay protection. CircleCI uses one when present,
otherwise a hash of the token's signed header and payload. Nonces are kept until `exp`
plus the accepted clock skew.

Earlier releases identified a token without a `jti` (CircleCI, Vercel) by its issuer, subject,
`iat` and `exp`. Those nonces are still honored until they expire, so a token
exchanged before an upgrade cannot be exchanged again after it. Because they cannot
tell two jobs apart when all four values are equal, a second such job gets a 401 for the
same package (or for the install exchange) until the nonce expires, shortly after the
token does. Requesting a new token with a later `iat` avoids the wait. New nonces are
never written in the earlier format, so while both releases serve traffic the earlier
one does not recognize tokens exchanged by the new one.

Successful exchanges create an `oidc_session` token with `read` plus the union
of the npm actions of every matching publish grant (`publish` for
`createPackage`, `stage` for `createStagedPackage`, `dist_tag` for
`manageDistTags`), record session metadata linked to the contributing
workloads, update their `last_exchanged_at`, and write an audit event. Failed exchanges return npm-compatible
generic messages. Once the token is verified, a failure also writes safe audit
metadata when the package exists. Tokens that fail verification appear only in the
Worker logs, as `npm.oidc.exchange.unverified_rejected`.

For an existing `@scope/pkg`, use its encoded name in the path. Treat the
returned token as a secret. The examples below discard each response body
so tokens stay out of terminal logs. Each request consumes a real exchange.

```sh
curl -fsS -X POST \
  -H "Authorization: Bearer $OIDC_ID_TOKEN" \
  "$NPM_REGISTRY/-/npm/v1/oidc/token/exchange/package/%40scope%2Fpkg" -o /dev/null
```

### Manage grants with npm trust

- `list` shows workloads with direct publish grants. Disabled workloads are
  included, without a marker, so they can be revoked. They cannot exchange
  tokens. Migrated grants keep their `tp_` IDs.
- `github`, `gitlab` and `circleci` reuse a matching workload or create one.
  A disabled identity returns `409 E_TRUST_DISABLED`.
- `revoke` deletes the grant and revokes the workload's live sessions. An
  `npm_trust` or migrated workload with no remaining grants is removed.

## OIDC installs

`POST /-/tarlane/v1/oidc/token/exchange/install` exchanges a CI or Vercel OIDC
`id_token` (same audience) for a short-lived read-only `oidc_session` token. The
token covers every package grant (`package` read scope) and every grant on an
active organization (`scope` read scope) of all enabled workloads matching the
`id_token`, whatever the grant permission. It expires after the shortest read
token lifetime of those workloads (default 30 minutes), never after the
`id_token`'s `exp`, and cannot publish, stage, change dist-tags, or manage.
Each `id_token` is accepted once for installs (separately from publishing).
Optional `X-Tarlane-Deployment-Id` and `X-Tarlane-Git-Sha` headers are stored
unverified for audit. Every rejected token returns the same `401`. When the
`id_token` cannot be verified, the reason is only in the Worker logs
(`npm.oidc.exchange.unverified_rejected`). Later failures record it in the
`npm.oidc.install_exchange.failure` audit event.

```sh
curl -fsS -X POST -H "Authorization: Bearer $OIDC_ID_TOKEN" \
  "$NPM_REGISTRY/-/tarlane/v1/oidc/token/exchange/install" -o /dev/null
```

The response includes the registry URL and expiration. The [install guide](https://sandrinodm.github.io/tarlane/npm/oidc-installs/)
shows how to pass the token to npm without printing it.

## Publishing details

[Publish validation](src/packages/publish) runs before metadata becomes visible.

### Package identity and attachments

- `name`, `_id`, and the route package name must match.
- The document must contain exactly one version entry.
- The manifest `name` and `version` must match the route and version key.
- The version must be valid semver.
- The document must include exactly one `.tgz` attachment.
- Optional `.sigstore` attachments must use Sigstore bundle content types and
  carry an in-toto statement whose subject is `pkg:npm/<name>@<version>` with
  the tarball's SHA-512. The bundle is accepted as raw JSON text (what npm,
  pnpm, and Yarn send) or base64, and the attachment content type must match
  the bundle's `mediaType` (v0.2 and v0.3 forms are accepted).
- The tarball attachment must be named `<name>-<version>.tgz`, with or without
  the scope (`@scope/pkg-1.0.0.tgz` or `pkg-1.0.0.tgz`). Other names are
  rejected with `E_ATTACHMENT_INVALID`.
- Tarball data must be valid non-empty base64 containing a gzip-compressed
  tar archive. Invalid checksums, missing file data and incomplete end markers
  return `400 E_ATTACHMENT_INVALID` before the version is reserved.
- The tarball must contain a `package.json` of at most 1 MiB with the published
  name and version. A different name or version returns `400 E_PACKAGE_NAME_MISMATCH`.
- The archive may not list the same file twice, hold devices or link outside the package.
- The archive may hold at most 10,000 entries, directories included. Larger
  archives return `400 E_ATTACHMENT_INVALID` with a message that names the limit.
- Declared attachment length, `dist.shasum`, and `dist.integrity` must match the
  decoded tarball bytes when present.

### Tags, conflicts and activation

- Dist-tags must point at the published version and cannot be semver ranges.
- Overlapping publishes retry the metadata write against the current revision.
  After three retries, a further conflict returns `409 E_REVISION_CONFLICT`.
  Check existing versions and tags before retrying.
- New package names follow npm's rules (214 characters, lowercase, no
  `~'!()*`, no unscoped core module names).
- READMEs over `MAX_README_BYTES` are truncated.
- Registry-owned fields (`_id`, `_npmUser`, `hasInstallScript`, and `dist`
  apart from `fileCount`/`unpackedSize`) are computed by the registry.
  `hasInstallScript` comes from the lifecycle scripts in the manifest and in the
  tarball's `package.json`, and from a root `binding.gyp`. `deprecated` is dropped
  from a new version. Use `npm deprecate` after publishing.
- A package without a `latest` tag gets one pointing at the new version.
  Package-level fields only change when the version becomes `latest`.
  Maintainers are kept when the client sends none.
- With a signing key, the version is signed at activation. Public keys are
  retained in D1 before signing, and remain available after rotation or disabling
  signing. Run maintenance with the old secret still configured before
  rotating. Maintenance retains it even if every
  version is already signed. Keys discarded before this upgrade cannot be recovered
  from signatures. Import their public keys or re-sign affected versions with cleanup.
- Uploaded provenance remains available through the authenticated
  `/-/npm/v1/attestations/{package}@{version}` artifact endpoint. Local manifests
  omit `dist.attestations` because npm 11 requires a registry-signed publish attestation
  with a trusted transparency-log entry in addition to publisher provenance.
  That publish-attestation service is not implemented. `npm audit signatures`
  verifies local registry signatures. It does not verify uploaded provenance.
  Passthrough manifests retain upstream attestation metadata. No package metadata
  is submitted to a public transparency service by this registry.
- Publish attempts write observable rows and audit events.
- The package's search index is rebuilt after activation.

A successful publish returns `{ "success": true }`. Use the error code to
identify which check failed.

| Status | Code                      | Meaning                                                 |
| ------ | ------------------------- | ------------------------------------------------------- |
| `400`  | `E_PUBLISH_INVALID`       | Malformed publish document or unsupported input.        |
| `400`  | `E_PACKAGE_NAME_MISMATCH` | Route, document, or manifest package identity mismatch. |
| `400`  | `E_VERSION_INVALID`       | Invalid semver version.                                 |
| `400`  | `E_ATTACHMENT_MISSING`    | Missing or mismatched tarball attachment.               |
| `400`  | `E_ATTACHMENT_INVALID`    | Invalid attachment metadata or bytes.                   |
| `400`  | `E_DIGEST_MISMATCH`       | Declared digest does not match decoded tarball bytes.   |
| `403`  | `E_FORBIDDEN`             | The grant or package publish policy blocks this action. |
| `409`  | `E_VERSION_EXISTS`        | Package version already exists.                         |
| `413`  | `E_PAYLOAD_TOO_LARGE`     | JSON body or tarball exceeds configured limits.         |
| `500`  | `E_STORAGE_FAILED`        | Publish activation failed after validation.             |

## Search details

Search is backed by D1 rows in `npm_search_tokens`.

- Tokens are generated from package name, unscoped name, scope, description,
  keywords, author, and maintainers.
- Package name matches carry the strongest weight.
- `size` defaults to `20`. Larger values are clamped to `250`, as on npmjs.
- `from` defaults to `0` and must be between `0` and `1000`.
- Anonymous search returns public packages only when `REGISTRY_REQUIRE_AUTH` is
  explicitly disabled.
- Authenticated search returns public packages plus private packages readable by
  the token.
- Search result `links.npm` values point at `NPM_REGISTRY_PUBLIC_URL` for this
  registry, not npmjs.com.
- Only the latest version of each package is indexed, so results, `total`, and pagination are per package.
- Query words also match as prefixes (`reac` finds `react`).
- Popularity and dependent counts are static compatibility values. Scores are
  synthetic and the `quality`/`popularity`/`maintenance` weights are ignored.
- Supported qualifiers include `scope:`, `keywords:` (`a,b` OR, `a+b` AND, `,-c` NOT),
  `author:` and `maintainer:` (exact name or email), `is:unstable` /
  `not:unstable` (latest major `0` / `1+`), `is:insecure` (no results),
  `not:insecure` (ignored), and `boost-exact:false`. At most 24 qualifier values
  are honored, an exact name match ranks first, and qualifier-only queries are
  ordered by most recent update.

Search responses use `Cache-Control: no-store` and `Vary: Authorization`.

## Storage model

The [D1 schema package](../../packages/db/README.md) owns the SQL migrations.
[Alchemy](../cli/src/stack/stack.ts) applies them locally and on deployment.
Tests load the same files through `readD1Migrations`.

| Area               | Tables                                                                                                           |
| ------------------ | ---------------------------------------------------------------------------------------------------------------- |
| Package metadata   | `npm_packages`, `npm_package_versions`, `npm_dist_tags`, `npm_attachments`                                       |
| Publishing         | `npm_publish_attempts`, `npm_staged_versions`, R2 tarball objects                                                |
| Change feed, hooks | `npm_package_changes` (trigger-written), `npm_hooks`, `npm_hook_deliveries` (pending retries), `npm_hook_cursor` |
| Auth               | `npm_tokens`, `npm_token_scopes`                                                                                 |
| Workloads (OIDC)   | `workloads`, `npm_workload_grants`, `npm_oidc_sessions`, `npm_oidc_session_workloads`, `npm_oidc_replay_nonces`  |
| Search             | `npm_search_tokens`                                                                                              |
| Passthrough        | `npm_passthrough_settings`, `npm_upstream_registries`                                                            |
| Audit              | `audit_logs`                                                                                                     |

Package tarballs are written to R2 under stable keys that include the package,
version, publish attempt id, and attachment filename (unscoped, as npmjs names
it). Registry signatures are stored on version rows. Provenance bundles are
stored as `provenance` attachments. Publish activation stages
objects before finalizing D1 rows so failed publishes can be observed and
cleaned up.

## Configuration

Set [deployment variables](../../README.md#settings) in the shell or `.env`.
[Alchemy](../cli/src/stack/stack.ts) supplies bindings and [request limits](../../packages/workers/src/defaults.ts).
The table lists the values the Worker receives.

| Setting                           | Purpose                                                                                                                                                             |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compatibility_date`              | Worker runtime compatibility date, shared by all Workers in `packages/workers/src/defaults.ts`.                                                                     |
| `DB`                              | Cloudflare D1 database binding for registry metadata.                                                                                                               |
| `BUCKET`                          | Cloudflare R2 bucket binding for tarballs and provenance artifacts.                                                                                                 |
| `NPM_REGISTRY_PUBLIC_URL`         | Public base URL used in OpenAPI metadata and generated tarball URLs.                                                                                                |
| `OIDC_AUDIENCE`                   | Expected audience for trusted publisher OIDC tokens, normally `npm:<registry-host>` such as `npm:npm.tarlane.example.com`.                                          |
| `OIDC_REPLAY_HASH_SECRET`         | Worker secret for HMAC hashing OIDC `jti` replay keys and upstream cache identities. `apps/cli/src/stack/stack.ts` generates it per stage and binds it as a secret. |
| `MAX_PUBLISH_BYTES`               | Maximum decoded tarball bytes accepted by publish validation (default 50 MiB). Expanded archives are also capped at the smaller of this value and 50 MiB.           |
| `MAX_JSON_BODY_BYTES`             | Maximum JSON request body bytes for publishing and staging (default 70 MiB). Access changes accept at most 16 KiB and dist-tags 4 KiB.                              |
| `MAX_README_BYTES`                | README truncation limit at publish. Default 256 KiB, capped at 1 MiB.                                                                                               |
| `MAX_README_BYTES_IN_D1`          | Deprecated compatibility fallback for the previous README byte limit name. Keep it during rollout until all environments define `MAX_README_BYTES`.                 |
| `PRIVATE_NOT_FOUND_MODE`          | `hide` (the default) masks private read denials as 404. With `reveal`, an authenticated caller lacking access gets 403.                                             |
| `REGISTRY_REQUIRE_AUTH`           | Requires registry authentication before serving all non-OIDC routes unless set to `false`, `0`, `no`, or `off`. Defaults to `true`.                                 |
| `NPM_SIGNING_PRIVATE_KEY`         | Optional PKCS#8 ECDSA P-256 key (PEM or base64) for `dist.signatures`. See [how to create one](#signing-key).                                                       |
| `DOWNLOADS`                       | Analytics Engine dataset binding receiving one data point per tarball download.                                                                                     |
| `DOWNLOADS_DATASET`               | Dataset name used by the downloads API's SQL queries. Defaults to `npm_downloads`.                                                                                  |
| `CLOUDFLARE_ACCOUNT_ID`           | Account id for Analytics Engine SQL queries.                                                                                                                        |
| `ANALYTICS_API_TOKEN`             | Account Analytics read token. Without it the downloads API returns `501`.                                                                                           |
| `TRUSTED_PUBLISHING_GITHUB_TOKEN` | Optional GitHub token that resolves private repositories for `npm trust github`.                                                                                    |
| `TRUSTED_PUBLISHING_GITLAB_TOKEN` | Optional GitLab token that resolves private projects for `npm trust gitlab`.                                                                                        |
| `LOG_LEVEL`                       | Lowest level that is logged. Defaults to `info`.                                                                                                                    |

Publishing and staging stream tarballs into temporary R2 objects and retain only bounded JSON metadata. The limits also apply when approving stored legacy documents. See [publishing limits](https://sandrinodm.github.io/tarlane/npm/publishing/#limits-and-error-codes) for the JSON structure and provenance budgets.

`tarlane deploy` creates the D1 database and R2 bucket, applies migrations,
generates `OIDC_REPLAY_HASH_SECRET`, and derives `NPM_REGISTRY_PUBLIC_URL` and
`OIDC_AUDIENCE` from the Worker URL or the configured npm domain, using the hostname
without a port. Deployments whose default audience previously included a port
must recreate their trusted publishers.

### Signing key

Print a new key for `NPM_SIGNING_PRIVATE_KEY`:

```sh
openssl ecparam -name prime256v1 -genkey -noout |
  openssl pkcs8 -topk8 -nocrypt -outform DER |
  openssl base64 -A
```

Once deployed, `/-/npm/v1/keys` lists its public key and key id.

### Upstream reads

Passthrough settings live in D1. A new database has a default npmjs upstream
and passthrough disabled. Enable passthrough and order upstreams in the
dashboard. [Upstream routing](src/upstreams) checks local data first and
protects locally owned scopes.

A minimum release age hides versions with missing, invalid or too-recent
timestamps. It applies to metadata, dist-tags, explicit versions and cached
tarballs. When an upstream is unavailable, the Worker can use stale metadata
to recheck eligibility for a verified cached tarball. Hourly cleanup removes
temporary `.fill-` objects older than 24 hours.

## Hook delivery

[Dispatch](src/packages/hooks/dispatch.ts) tracks a separate cursor for each
hook. Deliveries are at least once. Deduplicate using the envelope `id`
(`<hook id>:<change seq>`) and verify `x-npm-signature`. A retry may arrive
after a later event.

- Transport failures, timeouts, `429` and `5xx` responses allow three retries
  after 1, 5 and 30 minutes. Writes and hourly maintenance pick up due retries.
  Redirects, other `4xx` responses and blocked addresses stop delivery.
- A retry expires after 24 hours or when the endpoint, secret or access changes.
  The Worker keeps pending bodies in R2 under `hook-deliveries/`. If storage
  fails, it tries delivery once.
- A request has five seconds. The scheduler budgets ten seconds per hook and
  fifteen per owner, stops starting deliveries after twenty seconds and ends
  the run at twenty-seven seconds.
- One hook can have 100 deliveries waiting for a retry. Past that, a new
  delivery is attempted once.
- A user can create five hooks per package or scope and 100 total.
  Exceeding either limit returns `400 E_HOOK_INVALID`.

## Current scope

The [generated OpenAPI document](openapi.json) describes the mounted routes.

<details>
<summary>Route index by method and path</summary>

| Method   | Path                                                        | Purpose                                                                                                                                                  |
| -------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`    | `/-/ping`, `/-/whoami`                                      | Health check and token identity.                                                                                                                         |
| `GET`    | `/-/openapi.json`, `/-/docs`                                | Generated OpenAPI document and Scalar reference.                                                                                                         |
| `GET`    | `/{package}`                                                | Full or abbreviated packument, with ETag revalidation.                                                                                                   |
| `GET`    | `/{package}/{version, tag, or range}`                       | Resolve a version, tag or range, preferring `latest` when it satisfies the range. Ranges resolve for local packages only.                                |
| `GET`    | `/{package}/-/{tarball}`                                    | Tarball download (also `/@scope/pkg/-/@scope/pkg-1.0.0.tgz`).                                                                                            |
| `GET`    | `/{package}/{version}/files[/{path}]`                       | File browser for a published version. Files above 10 MiB return `413`.                                                                                   |
| `PUT`    | `/{package}`                                                | Publish, or apply `npm deprecate`.                                                                                                                       |
| `PUT`    | `/{package}/-rev/{rev}`                                     | `npm unpublish pkg@version`.                                                                                                                             |
| `DELETE` | `/{package}/-rev/{rev}`, `/{package}/-/{tarball}/-rev/…`    | `npm unpublish pkg --force` and the tarball delete that ends a version unpublish.                                                                        |
| `GET`    | `/-/package/{package}/visibility`                           | Package visibility.                                                                                                                                      |
| `POST`   | `/-/package/{package}/access`                               | `npm access set status=…` and `npm access set mfa=…`.                                                                                                    |
| `*`      | `/-/package/{package}/dist-tags[/{tag}]`                    | `npm dist-tag ls/add/rm`.                                                                                                                                |
| `*`      | `/-/package/{package}/trust[/{id}]`                         | Manage direct workload grants via `npm trust`. Listing needs publish access. Changes require an owner or administrator.                                  |
| `*`      | `/-/stage…`, `/-/package/{package}/version/{v}/status`      | Staged publishing (`npm stage`).                                                                                                                         |
| `POST`   | `/-/npm/v1/oidc/token/exchange/package/{package}`           | Trusted publishing token exchange (authenticates with the CI `id_token`).                                                                                |
| `POST`   | `/-/tarlane/v1/oidc/token/exchange/install`                 | Read-only install token exchange for workloads (CI or Vercel `id_token`).                                                                                |
| `GET`    | `/-/npm/v1/attestations/{package}@{version}`                | Provenance bundles published with a version. Proxies upstream for passthrough packages.                                                                  |
| `GET`    | `/-/npm/v1/keys`                                            | Signing keys for `npm audit signatures`, including the keys of every enabled upstream (scoped ones too) when passthrough is on.                          |
| `POST`   | `/-/npm/v1/security/advisories/bulk`                        | `npm audit`, forwarded upstream without local package names (passthrough only).                                                                          |
| `GET`    | `/-/v1/search`                                              | Search, one result per package.                                                                                                                          |
| `GET`    | `/-/npm/v1/tokens`, `/-/npm/v1/user`                        | `npm token list`, `npm profile get` (full results need an administrator token that can publish). Creating tokens and editing profiles is dashboard-only. |
| `*`      | `/-/npm/v1/hooks…`                                          | npm's hooks API (npm 11 dropped `npm hook`). Deliveries are signed with `x-npm-signature`.                                                               |
| `GET`    | `/_changes`, `/-/all`, `/-/all/since`                       | CouchDB-style change feed (poll using `since` and `limit`) and legacy package index.                                                                     |
| `GET`    | `/downloads/point/{period}/{package}`, `/downloads/range/…` | Download counts from Analytics Engine, in `api.npmjs.org` format. Supports up to 128 unscoped names. Aggregate totals return `400`.                      |
| `POST`   | `/-/npm/v1/tokens`, `/-/npm/v1/user`                        | Answers `501`. Tokens and profiles are managed in the dashboard.                                                                                         |
| `DELETE` | `/-/npm/v1/tokens/token/{token}`                            | Answers `501`, as above.                                                                                                                                 |
| `POST`   | `/-/npm/v1/security/audits/quick`                           | Answers `501`. Current npm versions use the bulk route.                                                                                                  |
| `GET`    | `/-/user/org.couchdb.user:{name}`                           | Returns `404` explaining that owners are managed in the dashboard (`npm owner add` calls this first).                                                    |

</details>

## API documentation

The Worker serves the OpenAPI document at `/-/openapi.json` and Scalar at
`/-/docs`. The [npm reference](reference/npm-registry-api.openapi.json) is a
separate compatibility fixture used by tests. Keep that file distinct from
the [generated Tarlane export](openapi.json).

For a route change, update its [contract](src/routes/packages/contract.ts),
API group, handlers and colocated tests. Every response needs a description
in [operationDocs](src/api/docs.ts). Refresh the route index above and run
`pnpm openapi:generate` from the repository root. The [docs site](../../README.md#docs-site)
reads both registry exports from `main`.

## Testing

Run these commands from the repository root. The first runs the full Worker
suite. The others isolate package requests and OIDC exchanges.

```sh
pnpm --filter @tarlane/npm-registry test
pnpm --filter @tarlane/npm-registry test src/routes/packages/index.spec.ts
pnpm --filter @tarlane/npm-registry test src/oidc/exchange.spec.ts
```

[Vitest](vitest.config.ts) starts workerd with local bindings. Use
[`testEnv`](src/test/env.ts) for validated bindings and migrations,
[`fetchApi`](src/test/fetch-api.ts) to exercise the HTTP handler and the
[private-mode helpers](src/test/registry-auth.ts) for authenticated requests.
Read the [compatibility rules](AGENT.md) before changing an npm endpoint.

## Known gaps

| Feature                         | Behavior                                                                                                                                                 |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Login, token creation and teams | Manage credentials, organizations and roles in the dashboard. The registry does not implement `npm login` or OTP challenges.                             |
| Audit                           | Bulk advisory checks require an unscoped passthrough upstream and a token. Local packages and owned scopes get no advisories. Quick audit returns `501`. |
| Provenance                      | Publication checks the package identity and tarball digest. Verification of the Fulcio chain and Rekor entry remains outside Tarlane.                    |
| Change feed                     | Poll with `since` and `limit`. Continuous feeds and `include_docs` are unsupported.                                                                      |
| Download counts                 | Analytics Engine retains three months of data.                                                                                                           |

Upstream response limits are 16 MiB for full package metadata, 4 MiB for keys,
attestations and advisories, and 1 MiB for OIDC discovery and key sets.
Oversized responses trigger a `502` or a stale cached response. Check
`npm.upstream.body_too_large` for the upstream ID and package path.

## Troubleshooting

| Symptom                       | Likely cause                                                                                                                                                                                          |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `401 E_AUTH_REQUIRED`         | Missing, malformed, expired, revoked, or CIDR-blocked bearer token.                                                                                                                                   |
| `403 E_FORBIDDEN`             | Token lacks the required grant, a trusted publishing session lacks the permission, or the package's `mfa` policy blocks token publishes. The `npm.package.publish.denied` audit event has the reason. |
| `403` on staged approval      | The approving token staged the version itself, is a trusted publishing session, lacks a publish grant, or (under a restrictive `mfa` policy) is not an administrator other than the staging one.      |
| `404 not found` for a package | Package is missing, it is private and the token cannot read it (hide mode), or the name is malformed.                                                                                                 |
| `409 E_VERSION_EXISTS`        | The package version has already been published.                                                                                                                                                       |
| `413 E_PAYLOAD_TOO_LARGE`     | Request body or tarball exceeds the configured Worker limit.                                                                                                                                          |
| `501 E_AUDIT_NOT_IMPLEMENTED` | Passthrough is disabled, so `npm audit` has no upstream to ask, or the legacy quick audit route was called.                                                                                           |
| `501 E_DOWNLOADS_UNAVAILABLE` | `CLOUDFLARE_ACCOUNT_ID` or `ANALYTICS_API_TOKEN` is not configured.                                                                                                                                   |
| `501 E_DASHBOARD_ONLY`        | `npm token create/revoke` or `npm profile set` (or a direct `PUT` of `maintainers`). Use the dashboard. `npm owner add/rm` fails earlier with `404` and a dashboard hint.                             |
| `404` from `/-/npm/v1/keys`   | `NPM_SIGNING_PRIVATE_KEY` is not set. npm reports the registry as unsigned.                                                                                                                           |
| Hook not firing               | Endpoint must be public HTTPS. Check `response_code` from `GET /-/npm/v1/hooks`. Dashboard changes deliver hourly.                                                                                    |
| `EMISSINGSIGNATUREKEY`        | `npm audit signatures` found a key id that `/-/npm/v1/keys` does not list. Check passthrough, enabled upstreams and cached keys.                                                                      |
| OpenAPI missing a route       | The endpoint is not part of the `HttpApi` definition in `src/api/api.ts` (add its group to `RegistryApi` and an `operationDocs` annotation).                                                          |
| Local tests cannot see tables | Run local D1 migrations or check `vitest.config.ts` migration loading.                                                                                                                                |
