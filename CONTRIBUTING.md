# Contributing to Tarlane

Use Node.js 24.11 or later on the 24.x line, or Node.js 26+, and the pnpm version pinned in `package.json`. Fork the repository,
clone your fork and run `pnpm install --frozen-lockfile`. Installation enables
Effect TypeScript diagnostics. Run `pnpm hooks:enable` once in your checkout to
enable formatting and lint fixes on staged files with Vite+.

## Choose a local development loop

- **Dashboard and registries** — Copy `.env.example` to `.env` and follow the
  [local setup](README.md#local-development). Use a development identity provider.
  Run `pnpm dev` with local D1 and R2 state.
- **Documentation** — Use the [docs worktree](README.md#docs-site) and target
  `docs-site` for guide changes. Run `npm ci`, `npm run typecheck`, `npm run build`
  and `npm run check` there. Test Pagefind and both API tabs with `npm run preview`.
  For registry route changes, run `pnpm openapi:generate` on the application
  branch and include the updated exports in your application pull request.

## Before opening a pull request

Add a regression test for behavior changes. Keep existing database migrations
intact and add a forward migration for schema changes. Run these checks from
the workspace root.

```sh
pnpm verify
pnpm test
pnpm cli:check
```

`pnpm cli:check` builds the dashboard, bundles both registry Workers and writes the
portable `@tarlane/cli` package to `apps/cli/dist/package`. It then audits the packed
tarball and boots its Workers locally. To check an existing build, run
`pnpm cli:check -- --no-build`. To build without the checks, run `pnpm build`.

Use `pnpm verify` for formatting, lint, JSDoc, type checking, Knip (including
unused exports and types) and dependency peer checks. Keep browser imports
client-safe and declare dashboard colors as custom properties in the root
palette in `apps/web/public/registry.css`. Append migrations to
`packages/db/src/migrations` using a unique, increasing
`YYYYMMDDHHMMSS_name.sql` filename. [CI](.github/workflows/ci.yml) rejects a change
to a migration that is already on the base branch.

`pnpm test` runs the package and release tests, and checks the import boundaries and
the dashboard palette. When adding a TypeScript
project, extend a preset from `@tarlane/ts-config` and add a reference to
the root `tsconfig.json`.

Alchemy requires Effect `~4.2.0` while its pinned Distilled clients declare a
4.1 peer range. The workspace allows these specific package pairs so that
everything shares one Effect runtime. On upgrades, review the exceptions
in `pnpm-workspace.yaml` and remove any that are no longer necessary. The
CLI tests load the Cloudflare provider and state layers offline.
Verify cloud operations in a test stage before a release.

For Worker changes, also run `pnpm worker:check` on macOS or Linux. This builds and boots the Workers
without deploying them. Add `docker`, `npm` or `web` to check one Worker. Use
`pnpm fix` to apply automated formatting and lint fixes, then review the diff.

For dashboard changes, run `pnpm exec playwright install --only-shell chromium` once and
then `pnpm test:browser`. It builds the dashboard first. Both commands accept `--no-build`
to reuse the last build.
Chromium checks keyboard navigation, form submissions, Docker commands and
fallback controls with local HTML fixtures. It also opens the built dashboard
Worker against a disposable D1 database. A seeded admin session exercises
user creation, login provider settings and sign-out, including session
revocation. The test does not contact an identity provider.
The gzipped JavaScript budgets are 5 KiB for the initial dashboard,
85 KiB with the finder and 110 KiB for the page with both editors.

When upgrading Miniflare, run
`TARLANE_NATIVE_R2_ABORT=1 pnpm --filter '@tarlane/*-registry' exec vitest run`
to exercise interrupted writes directly against the emulator. Miniflare can
report a connection loss for each aborted stream even after the Worker catches
the rejection. By default only those small fixtures consume the stream inside
the test Worker before forwarding completed writes to local R2.

## Release the CLI

CI packs `@tarlane/cli` on every pull request, installs it with npm in an empty project and
starts its three Workers.

To release, set `version` in `apps/cli/package.json` in a pull request. After it is merged and CI
has passed on `main`, publish a GitHub release for that commit with the tag `v<version>`. The
[publish workflow](.github/workflows/publish.yml) checks the tag, runs the full suite, and tests
the packed tarball. A maintainer then approves the `npm` environment, and after a 30-minute wait
the same tarball goes to npm with provenance. There is no npm token.

## Submit the pull request

Use a Conventional Commit subject such as `fix(npm): preserve scoped package names`.
Explain the user-visible change, how you tested it and any upgrade steps. Attach
screenshots for UI changes with credentials and identifying data removed.
Keep secrets, production data and local state out of the pull request.
Report potential vulnerabilities [privately](SECURITY.md).
