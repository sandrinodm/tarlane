# @tarlane/cli

[![npm version](https://img.shields.io/npm/v/@tarlane/cli.svg)](https://www.npmjs.com/package/@tarlane/cli)
[![CI](https://github.com/sandrinodm/tarlane/actions/workflows/ci.yml/badge.svg)](https://github.com/sandrinodm/tarlane/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/@tarlane/cli.svg)](https://github.com/sandrinodm/tarlane/blob/main/LICENSE)

Installs and operates [Tarlane](https://github.com/sandrinodm/tarlane), a private npm and Docker
registry, on your own Cloudflare account.

```sh
npx @tarlane/cli@latest deploy
```

The wizard asks for hostnames, the first admin, a login provider and secrets, and shows the account
and stage before it changes anything. You need Node.js 24 (24.11 or later) or 26+, and a
Cloudflare account that can manage Workers, D1, R2, Analytics Engine and Secrets Store.

Without custom domains, `deploy` prints a login callback URL. Register it with your provider, then
finish with `npx @tarlane/cli@latest deploy --resume`.

## Commands

| Command     | What it does                                                                                    |
| ----------- | ----------------------------------------------------------------------------------------------- |
| `deploy`    | Installs a stage, or updates or resumes one                                                     |
| `status`    | Shows the release, resources, URLs and settings. Read-only                                      |
| `doctor`    | Checks storage, Worker bindings, settings and public endpoints. Read-only                       |
| `configure` | Changes settings and keeps the rest. Use the CLI version installed on the stage                 |
| `upgrade`   | Saves a checkpoint, then moves the stage to this CLI's release                                  |
| `backup`    | Saves a recovery record. Add `--export-d1` for a SQL dump, `--inventory-r2` for an object list  |
| `destroy`   | Permanently deletes a stage, including one whose first install failed                           |
| `rollback`  | Returns to an earlier compatible release: `npx @tarlane/cli@<version> rollback --record <file>` |

Every command takes `--stage` (default `prod`, but required for `destroy`), `--account` and
`--profile`. With `--config`, `stage` in the file replaces the default. `deploy`, `configure`, `upgrade`, `rollback` and `destroy` also take `--dry-run`. Run a command with `--help` for all its flags.

`npx` doesn't install a `tarlane` command. Where you see `tarlane <command>`, run
`npx @tarlane/cli@<version> <command>`, or install it with `npm install --global @tarlane/cli`.

## Deploy from CI

Export `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and your secrets, then preview and apply:

```sh
npx @tarlane/cli@latest deploy --non-interactive --config tarlane.prod.json --dry-run
npx @tarlane/cli@latest deploy --non-interactive --config tarlane.prod.json --yes
```

`--yes` approves the plan and, on a new account, the creation of the state store (`tarlane-state-store`). Without it,
`--non-interactive` stops before changing anything. `--yes` never overrides a safety check. Run one deployment per stage at a time, because the state store has no lock.

## Configuration file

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

Keep secrets such as `GITHUB_CLIENT_SECRET` out of this file and out of CLI arguments. Supply them as
environment variables or at the masked prompts.

An omitted field keeps its current value. Set a field to `null` to remove it:

- `githubClientId` or `googleClientId`, or both the issuer and client ID for Okta and Auth0, removes
  that login provider.
- `webDomain`, `npmDomain` or `dockerDomain` returns to a generated URL. This changes login callbacks
  and the OIDC audience.
- `auth0AllowedConnections` allows every connection. An empty list is rejected.

Custom domains belong to `prod` unless `domainStage` names another stage. Any other stage refuses them.

### Optional features

These features need a secret, and stay off until you list its name in `enabledOptionalSecrets`:

| Name                              | Feature                                                   |
| --------------------------------- | --------------------------------------------------------- |
| `NPM_SIGNING_PRIVATE_KEY`         | npm registry signatures                                   |
| `ANALYTICS_API_TOKEN`             | npm download counts. Also set `cloudflareAccountId`       |
| `TRUSTED_PUBLISHING_GITHUB_TOKEN` | Private GitHub repository lookups when creating workloads |
| `TRUSTED_PUBLISHING_GITLAB_TOKEN` | Private GitLab repository lookups when creating workloads |

Omitting a name later doesn't turn its feature off. List it in `disabledOptionalSecrets`, or run
`configure --disable-optional-feature <name>`.

## Before you rely on a backup

- A D1 Time Travel bookmark expires, and it doesn't cover R2 objects or Worker secrets. Use
  `--export-d1`, protect the R2 bucket separately and keep your secrets in a secret manager.
- `--inventory-r2` lists objects and never copies them. It reads at most 20 pages. A larger bucket
  prints a `PARTIAL` warning and sets `truncated` in the file.
- Rewinding D1 discards later writes and can leave R2 out of step. Prefer an upgrade that repairs the
  schema.
- Backup files are private (`0600`) and never overwritten. If a backup fails partway, retry with a new
  `--out` path.

## Limits

- Until a login provider is configured, `deploy` and `configure` refuse to make a private registry
  public.
- After a change, the CLI tries each failing endpoint up to 4 times. If the checks still fail, the
  change is already applied. Run `doctor` before you deploy again.

## Recover a failed first install

If the first `deploy` stops before it saves a deployment record, `status` reports the stage as
incomplete and lists its resources. `--resume` and `upgrade` can't continue it. Choose one:

- **Use a new stage name.** Fix the cause, then run `tarlane deploy --stage <new-stage>`. If the failed
  stage claimed your custom domains, release them in the Cloudflare dashboard first and set
  `domainStage` to the new stage.
- **Remove the failed stage and start again.** Run `tarlane destroy --stage <stage>`, then deploy.

## Delete a stage

```sh
npx @tarlane/cli@latest destroy --stage test --dry-run
npx @tarlane/cli@latest destroy --stage test
```

`destroy` shows the account and everything it will delete, then asks you to type the stage name. In
CI, pass `--non-interactive --confirm <stage>` instead. Deletion can't be undone, and D1 Time Travel
bookmarks stop working with it.

- **The R2 bucket holds objects.** `destroy` always refuses. Copy what you need and empty the bucket in
  the Cloudflare dashboard first.
- **The database holds users, packages, images or credentials.** `destroy` refuses unless you pass
  `--delete-data`. Export the database first with `tarlane backup --stage <stage> --export-d1`, or from
  the Cloudflare dashboard if the first install failed.
- **The saved state doesn't identify the database or bucket.** `destroy` can't check it and refuses
  unless you pass `--delete-data`. Look at it in the Cloudflare dashboard first.
- **It stops partway.** Fix the reported cause and run the same command again.

## Reconcile D1 migration history

Commands that change a stage stop when the migrations applied to D1 differ from its deployment record.

If an upgrade was interrupted, run `tarlane upgrade --stage <stage>` or
`tarlane deploy --stage <stage> --resume` with the same CLI release. It continues only when the applied
migrations match the start of that release's list and Alchemy's saved state confirms them. Applied
migrations don't run again, and a Worker the interrupted run didn't create is created.

If the CLI refuses, find the cause before you change anything:

1. Stop other deployments of the stage and export the database with
   `tarlane backup --stage <stage> --export-d1`. If the stage has no readable deployment record, export it
   with Wrangler or the Cloudflare dashboard.
2. Read the applied migrations in the D1 console:

   ```sql
   SELECT id, name, hash FROM __alchemy_migrations ORDER BY id;
   ```

3. Compare names, hashes and order with `migrations` in the npm package's `release-manifest.json`, and
   with the `Registry` resource in Alchemy's state.
4. Act on the difference:

   | Difference                                  | What to do                                                                                      |
   | ------------------------------------------- | ----------------------------------------------------------------------------------------------- |
   | Extra rows from another release             | Use the CLI release with exactly those migrations                                               |
   | Changed hash, unknown name, different order | Something else migrated the database. Compare the schema with the release's SQL files           |
   | Schema changes without a row                | A migration stopped partway. Inspect the tables before you retry, because the whole file reruns |
   | Another database or account                 | Check `--account`, `--profile` and `--stage`                                                    |

Never edit `__alchemy_migrations` or Alchemy's state to make the histories match. That can skip or repeat
a migration.

## License

[MIT](https://github.com/sandrinodm/tarlane/blob/main/LICENSE)
