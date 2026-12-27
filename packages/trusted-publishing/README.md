# @tarlane/trusted-publishing

Provider adapters for CI identities on GitHub Actions, GitLab CI/CD, CircleCI
and Vercel. The dashboard uses them to save a workload, and the npm registry to
match verified OIDC claims to it.

```ts
import { workloadProviderAdapters } from '@tarlane/trusted-publishing';

workloadProviderAdapters
  .filter((provider) => provider.supportsPublish)
  .map((provider) => provider.id);
// ['github', 'gitlab', 'circleci']
```

## From claims to a grant

1. Decode input with `decodeStrictOption`, `decodeStrictResult` or `firstProblem`.
   The [strict schema helpers](src/schema.ts) reject unknown claim keys.
2. Use `canonicalizeWorkloadClaims` for dashboard input, `npm trust` and
   stored rows. [Normalization](src/workloads.ts) fixes key order, sorts and
   deduplicates lists, and lowercases CircleCI UUIDs.
3. After the [registry verifies the token](../../apps/npm-registry/src/oidc/jwt.ts),
   the adapter extracts immutable owner and subject IDs to find candidates.
   Match the remaining claims before applying package or organization grants.

## Save a workload

Before saving, also run `ciSelectorProblem` on the normalized configuration.
It returns a message for a selector that could never match or that would break
the generated CI file, and `null` otherwise. Rows that are already stored are
matched without this check.

`resolveTrustedPublisherIdentity` from [`@tarlane/trusted-publishing/effect`](src/effect.ts)
looks up the immutable repository and owner IDs for a GitHub or GitLab project.
It needs an `HttpClient`, and takes optional `githubToken` and `gitlabToken`
values for private repositories. It fails with `TrustedPublisherIdentityUnresolved`,
whose `message` is safe to show to users. CircleCI and Vercel claims already
contain the IDs.

## Provider differences

[GitHub Actions](src/github.ts), [GitLab CI/CD](src/gitlab.ts) and
[CircleCI](src/circleci.ts) support installs and trusted publishing.
`grantActionsFromNpmPermissions` and `npmPermissionsFromGrantActions` translate
`createPackage`, `createStagedPackage` and `manageDistTags` in both directions.

[Vercel](src/vercel.ts) supports installs only. It checks `owner_id`,
`project_id` and an allowed environment, using `custom_environment_id` for
custom environments. The adapter rejects the default team audience and
restricts signing keys to `oidc.vercel.com`.

When changing matching rules, check the [identity fixtures](src/workloads.spec.ts)
and the [registry exchange tests](../../apps/npm-registry/src/oidc/exchange.spec.ts).
