<p align="center">
  <img src="assets/brand/hero.jpg" alt="Tarlane" width="100%">
</p>

# Tarlane

Tarlane is a private npm and Docker registry you run in your own Cloudflare account.
Publish packages with npm, push OCI images with Docker, and manage access to both
from one dashboard. Three Workers share metadata in D1 and store artifacts in R2.

[Getting started](https://sandrinodm.github.io/tarlane/getting-started/) ·
[Deploy](#deployment) · [Run locally](#local-development) ·
[Examples](examples/README.md) · [Contribute](CONTRIBUTING.md)

## Use an existing registry

Sign in to the dashboard and create an npm token or a Docker credential. Each
registry has its own hostname. Replace the examples below with the addresses
your administrator supplied.

### npm client configuration

To route only `@acme` packages through Tarlane, put these lines in your
project's `.npmrc`. Set `TARLANE_NPM_TOKEN` in your environment and leave the
variable reference in the file.

```ini
@acme:registry=https://npm.tarlane.example.com/
//npm.tarlane.example.com/:_authToken=${TARLANE_NPM_TOKEN}
```

Run `npm ping --registry=https://npm.tarlane.example.com/` to check access.
Use `npm whoami --registry=https://npm.tarlane.example.com/` to confirm the
token name. To publish under a scope, an administrator
must first create the matching organization. Try the [scoped package](examples/npm-package-with-org/README.md)
or [unscoped package](examples/npm-package/README.md).

### Docker client configuration

Set `TARLANE_DOCKER_PASSWORD` to a Docker credential with pull access to the
repository. Use the registry host without a URL scheme.

```sh
printf '%s\n' "$TARLANE_DOCKER_PASSWORD" | docker login docker.tarlane.example.com --username tarlane --password-stdin
docker pull docker.tarlane.example.com/team/api:latest
```

The pull assumes `team/api:latest` already exists. On an empty registry,
[build and push the example image](examples/docker-image/README.md).

### Access for teams and CI

A maintainer can publish packages or push images within a granted scope.
An owner can also manage access. An administrator can grant a role on a single
package or repository, an npm organization, or a Docker namespace.
[Access and roles](https://sandrinodm.github.io/tarlane/access-and-roles/) explains how grants combine.

For CI, a [workload](https://sandrinodm.github.io/tarlane/workloads/) exchanges an
OIDC identity for a short-lived npm token. GitHub Actions, GitLab CI/CD and CircleCI
support [publishing](https://sandrinodm.github.io/tarlane/npm/trusted-publishers/)
and [installs](https://sandrinodm.github.io/tarlane/npm/oidc-installs/).
Vercel supports installs only. For [Docker CI](https://sandrinodm.github.io/tarlane/docker/ci-cd/),
issue a credential scoped to the target repository.

## Set up the checkout

Use Node.js 24.11 or later on the 24.x line, or Node.js 26+, with pnpm 12.30.1.
Run the remaining workspace commands from the repository root.

```sh
git clone https://github.com/sandrinodm/tarlane.git
cd tarlane
pnpm install --frozen-lockfile
cp -n .env.example .env
```

You can run `pnpm verify` and `pnpm test` without a Cloudflare deployment.
For dashboard sign-in, set `TARLANE_ADMIN_EMAIL` in `.env` to the verified
email your provider returns. The first admin is created only when the database
has no users. Changing this value later leaves existing accounts untouched.

## Local development

```sh
pnpm dev
```

Alchemy starts the dashboard and both registries with local D1 and R2, applies
migrations and prints the service URLs. It keeps everything in `.alchemy` and doesn't
need a Cloudflare account. Ports vary. Register the [callback](#dashboard-login)
using the dashboard URL, set the provider credentials in `.env`, and restart
the stack. Use the npm and Docker URLs printed by the running stack for
[client tests](examples/README.md).

## Deployment

The operator CLI installs, inspects, configures, upgrades, backs up, rolls back and deletes
a named stage. You don't need a copy of this repository.

### Deploy with the Operator CLI

Requires Node.js 24.11+ (or Node.js 26+) and a Cloudflare account with permission
to manage Workers, D1, R2, Analytics Engine, and Secrets Store. No Tarlane service
ever holds the Cloudflare credentials you deploy with.

The optional `ANALYTICS_API_TOKEN` is a separate Cloudflare token. It is stored as a
secret on the npm and dashboard Workers in your own account. Create a token for it that
can only read Account Analytics.

```sh
npx @tarlane/cli@latest deploy
```

`deploy` defaults to stage `prod`, displays the selected Cloudflare account and
stage before proceeding, and guides you through hostname setup, first-admin email,
login provider configuration, and masked secret entry. Authenticate interactively
via either a masked on-demand Cloudflare API token + account ID prompt (used for
that run only, never saved to disk) or Alchemy's Cloudflare profile flow
(including browser OAuth). Never pass passwords, signing keys, or bearer tokens in
CLI arguments.

In CI, export `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` (or pass `--account <id>`)
and the operator secrets, then preview the change and apply it:

```sh
npx @tarlane/cli@latest deploy --non-interactive --config tarlane.prod.json --dry-run
npx @tarlane/cli@latest deploy --non-interactive --config tarlane.prod.json --yes
```

`--yes` approves the plan and, on a new account, the creation of the state store.
Without a terminal, applying stops unless you pass it. It never overrides a safety check.

Example non-secret `--config tarlane.prod.json` file (supply secrets such as
`GITHUB_CLIENT_SECRET` via environment variables or masked prompts):

```json
{
  "stage": "prod",
  "webDomain": "tarlane.example.com",
  "npmDomain": "npm.tarlane.example.com",
  "dockerDomain": "docker.tarlane.example.com",
  "domainStage": "prod",
  "adminEmail": "admin@example.com",
  "githubClientId": "Iv1.0123456789abcdef"
}
```

For custom domains, `deploy` prints the exact OAuth/OIDC callback URLs before
applying and requires a login provider on fresh install. For generated `workers.dev`
URLs, `deploy` requires `adminEmail`, prints the generated dashboard URL and callback
URLs, and records pending onboarding state. Until a login provider is configured,
`deploy` and `configure` refuse to make a private registry public. Finish dashboard
login setup with:

```sh
npx @tarlane/cli@latest deploy --stage prod --resume
```

Running the `deploy` wizard again on an installed stage lists its hostnames and offers
to keep them. Before you confirm an update, `deploy` prints the changed settings and
their effect on OIDC audiences and login callbacks.

If a first install or an upgrade stops partway, follow
[Recover a failed first install](apps/cli/README.md#recover-a-failed-first-install) or
[Reconcile D1 migration history](apps/cli/README.md#reconcile-d1-migration-history).

Tarlane saves the state of every stage in its own Worker, `tarlane-state-store`, separate from the
`alchemy-state-store` that other Alchemy projects in the account may use. When a new CLI release
needs a newer store, `deploy` and `upgrade` ask before they update it. Older CLI releases can't use
the updated store, and that includes rolling back with one.

Because the state store does not provide an atomic remote stage lock,
serialize `deploy`, `configure`, `upgrade`, and `rollback` runs per stage; the CLI
rechecks remote state immediately before apply and aborts if concurrent changes are
detected.

To deploy unreleased code, build the CLI from a checkout and use it on a test stage:

```sh
pnpm cli:check
node apps/cli/dist/package/bin/tarlane.mjs deploy --stage test
```

`pnpm cli:check` builds the package, checks it and leaves it in `apps/cli/dist/package`.
To check an existing build, run `pnpm cli:check -- --no-build`.

To also verify a real clean `npm install --ignore-scripts` in an isolated empty
`HOME`, run `pnpm cli:check -- --npm-install`.

#### Optional features that need a secret

The CLI ignores an exported optional secret until you enable it by name. List the names
in the `--config` file and keep the values in the environment or enter them at the
masked prompts:

```json
{
  "enabledOptionalSecrets": ["NPM_SIGNING_PRIVATE_KEY", "ANALYTICS_API_TOKEN"],
  "cloudflareAccountId": "0123456789abcdef0123456789abcdef"
}
```

The other names are `TRUSTED_PUBLISHING_GITHUB_TOKEN` and `TRUSTED_PUBLISHING_GITLAB_TOKEN`.
An enabled feature stays on when a later config omits it or lists `[]`, so its secret is
still required. To turn one off and remove its secret, list the name in
`disabledOptionalSecrets`, or use the flag:

```sh
npx @tarlane/cli@latest configure --stage prod --disable-optional-feature NPM_SIGNING_PRIVATE_KEY
```

If the stage runs an older release, replace `latest` with that version.

To retire a login provider, set its client ID to `null` (for Okta and Auth0, also the
issuer) in the `--config` file, or pass `--disable-provider` to `configure`. Its secret is
then no longer required.

#### Resupplying secrets on a fresh machine

Generated secrets (`SESSION_SECRET`, `OIDC_REPLAY_HASH_SECRET`) stay preserved
through Alchemy resource identities. Operator-supplied secrets (such as
`GITHUB_CLIENT_SECRET`, `OKTA_CLIENT_SECRET`, `NPM_SIGNING_PRIVATE_KEY`,
`ANALYTICS_API_TOKEN`, or trusted-publishing tokens) are never stored in remote
state or non-secret outputs. Because Cloudflare deletes omitted managed secret
bindings on Worker updates, keep operator secrets in your secret manager and
export them (or enter them at masked prompts) when running `configure`, `upgrade`,
or `rollback` from a clean machine; the CLI fails before planning if any required
secret is missing.

#### Operator CLI commands

`npx` doesn't install a `tarlane` command. Where this guide or the CLI's output shows
`tarlane <command>`, run `npx @tarlane/cli@<version> <command>`, or install the package
with `npm install --global @tarlane/cli`. `configure` needs the release that is installed
on the stage.

| Command                                                        | Purpose                                                                                                                                                        |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tarlane deploy [--stage prod]`                                | Interactive wizard, `--config` non-interactive install, `--resume`, or `--dry-run`                                                                             |
| `tarlane status [--stage prod] [--json]`                       | Read-only release, stage, resource IDs, URLs, and non-secret config summary                                                                                    |
| `tarlane doctor [--stage prod]`                                | Read-only binding/config checks and unauthenticated `/login`, `/-/ping`, and `/v2/` probes                                                                     |
| `tarlane configure [--stage prod]`                             | Merge non-secret config edits on the installed release version while preserving unedited settings                                                              |
| `tarlane upgrade [--stage prod] [--dry-run]`                   | Compare SemVer versions, inspect pending/breaking migrations, capture a pre-upgrade checkpoint, apply, and verify                                              |
| `tarlane backup [--stage prod] [--export-d1] [--inventory-r2]` | Save a private (`0600`) recovery record (D1 Time Travel bookmark, all 3 active Worker versions, migrations) plus optional durable D1 SQL dump and R2 inventory |
| `npx @tarlane/cli@<version> rollback --record <file>`          | Roll back to a prior compatible release after verifying account, stage, storage IDs, and schema compatibility                                                  |
| `tarlane destroy --stage <stage> [--dry-run]`                  | Permanently delete a stage, including one whose first install failed                                                                                           |

`status` and `doctor` are strictly read-only and never create or update
the state store. `doctor` verifies D1/R2 existence, live Worker
`/settings` bindings (`DB`, `BUCKET`, generated secrets, and required secrets),
and unauthenticated `/login`, `/-/ping`, and `/v2/` endpoint contracts without
sending admin credentials; passing checks do not prove an authenticated sign-in,
publish, push, or artifact read.

#### Recovery limits and rollbacks

- A **D1 Time Travel bookmark** is a time-limited checkpoint and does **not** back
  up R2 objects (npm tarballs, OCI blobs) or Worker secrets.
- Always pair checkpoints with durable D1 SQL exports (`--export-d1`), separate
  R2 protection/inventory (`--inventory-r2`), and external storage of operator
  secrets.
- `--inventory-r2` reads at most 20 pages of results from Cloudflare's API. If the
  bucket has more objects, the command still succeeds, prints a `PARTIAL` warning
  and marks the inventory `truncated`.
- `rollback` refuses unknown compatibility or rollbacks that cross a breaking
  schema migration (such as `20261028100000_workloads.sql`). Prefer repairing
  forward; manually rewinding D1 discards intervening writes and must be
  reconciled with R2 contents and scheduled jobs.

#### What a stage contains

[The stack](apps/cli/src/stack/stack.ts) applies D1 migrations, provisions the R2 bucket and
Analytics Engine dataset, and creates the session and OIDC replay secrets. It deploys the
three Workers. Alchemy keeps deployment state in your account. For CI credentials and the
full resource list, see [Deployment and runtime](https://sandrinodm.github.io/tarlane/deployment-and-runtime/).

#### Delete a stage

```sh
npx @tarlane/cli@latest destroy --stage test --dry-run
npx @tarlane/cli@latest destroy --stage test
```

This permanently deletes the stage's Workers, database, bucket and secrets after you type the
stage name. It refuses while the R2 bucket holds objects, and needs `--delete-data` when the
database holds users, packages, images or credentials.

### Dashboard login

Choose a provider and register its callback. Replace `<dashboard>` with the web
hostname. For generated `workers.dev` hosts you can deploy once to learn the URL,
then configure the provider before signing in.

| Provider | Application             | Callback URL                                   |
| -------- | ----------------------- | ---------------------------------------------- |
| Okta     | OIDC Web Application    | `https://<dashboard>/api/auth/okta/callback`   |
| Auth0    | Regular Web Application | `https://<dashboard>/api/auth/auth0/callback`  |
| GitHub   | OAuth App               | `https://<dashboard>/api/auth/github/callback` |
| Google   | Web application         | `https://<dashboard>/api/auth/google/callback` |

Follow the [Okta](https://sandrinodm.github.io/tarlane/login/okta/) or
[Auth0](https://sandrinodm.github.io/tarlane/login/auth0/) setup guide, or see
[Authentication](https://sandrinodm.github.io/tarlane/authentication/) for GitHub
and Google. Invite users in **Users**. Before retiring a provider, test the
replacement in a private window.

### Custom domains

Each host must belong to a zone in the deployment account. Leave these settings
unset for generated URLs. Use distinct hosts for each stage and set `domainStage` to
the deployment stage.

```json
{
  "webDomain": "tarlane.example.com",
  "npmDomain": "npm.tarlane.example.com",
  "dockerDomain": "docker.tarlane.example.com",
  "domainStage": "prod"
}
```

Choose the npm domain before creating workloads. It determines the
`npm:<hostname>` audience. If the hostname changes, update the workload
configuration. Keep R2 private so reads pass through registry authorization.

### Settings

These variables configure `pnpm dev`, where setting an optional secret enables its feature.
The operator CLI takes non-secret settings from its wizard, `--config` file or `configure` flags instead.
From the environment it reads your Cloudflare credentials and the secrets the stage needs.
[Optional secrets must be enabled by name](#optional-features-that-need-a-secret).
A first install with `--non-interactive` and without `--config` also takes the admin email
from `TARLANE_ADMIN_EMAIL`.

[.env.example](.env.example) lists the settings read from the environment.
[Deployment settings](apps/cli/src/stack/config/settings.ts) are validated before the
stack creates resources. [Worker bindings](apps/cli/src/stack/workers/bindings.ts) map them
to each app, and [secret grants](apps/cli/src/stack/workers/grants.ts) restrict which
credentials each Worker receives. [Worker limits](packages/workers/src/defaults.ts)
are shared with the local runtimes.

<details>
<summary>Deployment variables and defaults</summary>

| Variable                                                 | Default                 | Purpose                                                                                                                        |
| -------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `LOG_LEVEL`                                              | `info`                  | Worker log threshold. Accepts `trace`, `debug`, `info`, `warn`, `error`, `fatal` or `none`.                                    |
| `TARLANE_DOMAIN_STAGE`                                   | `prod`                  | Only this stage may deploy the configured custom domains.                                                                      |
| `TARLANE_WEB_DOMAIN`                                     | unset (`workers.dev`)   | Dashboard custom domain                                                                                                        |
| `TARLANE_NPM_DOMAIN`                                     | unset (`workers.dev`)   | npm registry custom domain. Also sets the OIDC audience                                                                        |
| `TARLANE_DOCKER_DOMAIN`                                  | unset (`workers.dev`)   | Docker registry custom domain                                                                                                  |
| `TARLANE_ADMIN_EMAIL`                                    | unset                   | Verified email for the first admin. Used only when the database has no users                                                   |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`               | unset                   | Enables GitHub login. The secret is bound as a Worker secret                                                                   |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`               | unset                   | Enables Google login. The secret is bound as a Worker secret                                                                   |
| `OKTA_ISSUER`, `OKTA_CLIENT_ID`, `OKTA_CLIENT_SECRET`    | unset                   | Enables Okta login (OIDC). Set all three values. Use an HTTPS issuer or a bare domain                                          |
| `AUTH0_ISSUER`, `AUTH0_CLIENT_ID`, `AUTH0_CLIENT_SECRET` | unset                   | Enables Auth0 login (OIDC). Set all three values. Tarlane adds a trailing `/` to the issuer                                    |
| `OKTA_TOKEN_AUTH_METHOD`                                 | `client_secret_basic`   | Okta accepts `client_secret_basic` or `client_secret_post`                                                                     |
| `AUTH0_TOKEN_AUTH_METHOD`                                | `client_secret_post`    | Auth0 accepts `client_secret_basic` or `client_secret_post`                                                                    |
| `AUTH0_ALLOWED_CONNECTIONS`                              | unset (all)             | Comma-separated Auth0 connection strategies that may sign in (for example `auth0,samlp`). Strongly advised                     |
| `AUTH0_BACKCHANNEL_LOGOUT_ENABLED`                       | `false`                 | Enables Auth0 back-channel logout (Auth0 Enterprise plan). Ends dashboard sessions when Auth0 does                             |
| `OKTA_UNIVERSAL_LOGOUT_ENABLED`                          | `false`                 | Enables Okta Universal Logout (Global Token Revocation)                                                                        |
| `OKTA_UNIVERSAL_LOGOUT_ISSUER`                           | origin of `OKTA_ISSUER` | Okta org issuer that signs Universal Logout requests (custom domain or custom authorization server)                            |
| `OKTA_UNIVERSAL_LOGOUT_REVOKE_REGISTRY_TOKENS`           | `false`                 | Also revoke the user's npm tokens and Docker credentials on Universal Logout (breaks CI using them)                            |
| `SESSION_IDLE_LIFETIME_SECONDS`                          | `3600`                  | Dashboard idle session lifetime. Must not exceed the absolute lifetime                                                         |
| `SESSION_ABSOLUTE_LIFETIME_SECONDS`                      | `3600`                  | Dashboard absolute session lifetime. Also the `max_age` sent to Okta and Auth0                                                 |
| `REGISTRY_REQUIRE_AUTH`                                  | `true`                  | `false` allows anonymous npm reads of public packages (unscoped packages are public by default)                                |
| `PRIVATE_NOT_FOUND_MODE`                                 | `hide`                  | `hide` returns 404 for private packages to unauthorized callers. `reveal` returns 403 for authenticated callers without access |
| `DOCKER_REQUIRE_AUTH`                                    | `true`                  | `false` allows anonymous Docker pulls                                                                                          |
| `DOCKER_ENABLE_DELETE`                                   | `false`                 | `true` enables manifest, tag, and blob deletes and permanent hourly garbage collection                                         |
| `NPM_SIGNING_PRIVATE_KEY`                                | unset                   | Enables npm registry signatures. Bound as a Worker secret                                                                      |
| `TRUSTED_PUBLISHING_GITHUB_TOKEN`                        | unset                   | Secret for resolving private GitHub repositories when creating workloads                                                       |
| `TRUSTED_PUBLISHING_GITLAB_TOKEN`                        | unset                   | Secret for resolving private GitLab repositories when creating workloads                                                       |
| `CLOUDFLARE_ACCOUNT_ID`                                  | unset                   | Account id for npm download count queries. Also needed by CI deploys                                                           |
| `ANALYTICS_API_TOKEN`                                    | unset                   | Account Analytics read token. Enables npm download counts together with `CLOUDFLARE_ACCOUNT_ID`                                |

</details>

### Upgrading

`tarlane upgrade` shows pending migrations, saves a checkpoint and applies the release. Review the [migration history](packages/db/src/migrations) for changes since your
last deployment. Take a D1 backup before upgrading.

## Operational notes

Both registries require authentication by default. Keep `REGISTRY_REQUIRE_AUTH`
and `DOCKER_REQUIRE_AUTH` enabled for a private deployment. Review retention
before enabling `DOCKER_ENABLE_DELETE`, which permits deletion and permanent
garbage collection.

| Hourly job (UTC)    | What it cleans up                                                                                                                                                                |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| npm at minute 23    | Retries cleanup after interrupted publishes, clears temporary copies after 24 hours, and removes quarantined artifacts and unreviewed staged versions after 30 days.             |
| Docker at minute 37 | Cancels expired uploads and reclaims unlinked blobs from cancelled uploads after 24 hours. With deletion enabled, it also purges deleted manifests after a 24-hour grace period. |

For a failed push, check the [layer upload limit](https://sandrinodm.github.io/tarlane/docker/registry/#large-layers).
For request failures, filter [Worker logs](packages/logger/README.md) by
`service` and `annotations.event`, then follow `traceId`.

## Repository layout

| Worker                                   | Start here                                           | Responsibilities                                                     |
| ---------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------- |
| [Dashboard](apps/web/README.md)          | [Request handler](apps/web/src/app/worker.server.ts) | Sign-in, access grants, credentials, packages, images and audit logs |
| [npm](apps/npm-registry/README.md)       | [API groups](apps/npm-registry/src/api/api.ts)       | Publishing, installs, upstreams, workloads and hooks                 |
| [Docker](apps/docker-registry/README.md) | [HTTP handler](apps/docker-registry/src/app.ts)      | Bearer tokens, uploads, manifests and OCI discovery                  |

Shared code covers [D1 queries and migrations](packages/db/README.md),
[R2 storage](packages/storage/README.md), [Worker lifecycles](packages/workers/README.md),
[IDs and hashing](packages/crypto/README.md), [logging](packages/logger/README.md),
[credentials](packages/credentials/README.md), [network requests](packages/net/README.md),
[npm](packages/npm/README.md), [OCI](packages/oci/README.md),
[workload providers](packages/trusted-publishing/README.md) and
[TypeScript settings](packages/ts-config/README.md).

## Workspace commands

| Task                                                        | Command                 |
| ----------------------------------------------------------- | ----------------------- |
| Check formatting, lint, types, JSDoc, unused code and peers | `pnpm verify`           |
| Run all tests                                               | `pnpm test`             |
| Build and boot the Workers locally                          | `pnpm worker:check`     |
| Build the portable `@tarlane/cli` npm package               | `pnpm build`            |
| Build `@tarlane/cli`, check its tarball and boot 3 Workers  | `pnpm cli:check`        |
| Build the dashboard and test it in Chromium                 | `pnpm test:browser`     |
| Refresh both API specifications after route changes         | `pnpm openapi:generate` |
| Enable the pre-commit hook in this checkout                 | `pnpm hooks:enable`     |

See [Contributing](CONTRIBUTING.md) for browser setup, tests and pull requests,
[CI](.github/workflows/ci.yml) for the automated checks, and
[Security](SECURITY.md) for private vulnerability reporting.

## Docs site

The [public guides and API references](https://sandrinodm.github.io/tarlane/)
build from the separate [docs-site branch](https://github.com/sandrinodm/tarlane/tree/docs-site).
Follow the [site README](https://github.com/sandrinodm/tarlane/blob/docs-site/README.md)
to run the site locally, preview API changes from this checkout and publish to GitHub Pages.

## License

[MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
