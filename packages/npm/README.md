# @tarlane/npm

Rules for npm package names, versions, metadata and tarballs, shared by the npm
registry and the dashboard.

```ts
import { maxSatisfyingVersion, newPackageNameProblem, parsePackageName } from '@tarlane/npm';

parsePackageName('@acme%2Fwidget')?.scope; // '@acme'
newPackageNameProblem('@acme/widget'); // null
maxSatisfyingVersion(['1.2.0', '1.4.0', '2.0.0'], '^1.0.0'); // '1.4.0'
```

## Choose the right check

- [Name parsing](src/names.ts) handles encoded and split scoped names on
  reads. For a first publish, also run `newPackageNameProblem`. It returns
  a reason when the name violates the rules for new packages.
- [Semver helpers](src/semver.ts) compare versions and resolve ranges.
  `maxSatisfyingVersion` returns `null` for no match, an invalid range, or one
  longer than 256 characters.
  The registry handles dist-tags such as `latest` separately.
- [Abbreviated metadata](src/manifest/abbreviated.ts) gives install clients a smaller
  response, including `hasInstallScript`. [Manifest summaries](src/manifest/summary.ts)
  extract the fields shown on package pages.
- [Search tokenization](src/search/tokenize.ts) normalizes both search queries
  and indexed text.

## Update registry data

Use [`@tarlane/npm/registry`](src/registry/index.ts) in the dashboard and npm
Worker for operations that need D1. [Dist-tag mutations](src/registry/dist-tags.ts)
update the tag and package summary together. [Revision checks](src/registry/revisions.ts)
reject stale writes, and the [search index](src/registry/search-index.ts) retries
from a fresh snapshot when the package changes during indexing.
[Field weights](src/search/weights.ts) rank a match on the name or scope above
one in the description. When `latest` moves another way, such as an unpublish, take the
new package summary from [`replacementPackageFields`](src/registry/package-metadata.ts).

## Read a tarball

Import these from [`@tarlane/npm/effect`](src/effect.ts). They stream the archive and
stop at a size limit.

| Function             | Use                                                                         |
| -------------------- | --------------------------------------------------------------------------- |
| `inspectTarball`     | Check a publication and get its package.json, README and `binding.gyp` flag |
| `listGzipTarEntries` | List the files of a stored package                                          |
| `readGzipTarEntry`   | Read one file of a stored package                                           |

All three [read headers the way npm does](src/tarball/header.ts), so the file browser shows
what an install would unpack. Publish with `strict: true`: it rejects archives that tar
readers could unpack differently, which could otherwise hide a file from the registry. It
also rejects devices, and links that point outside the package.

`inspectTarball` fails with `TarballTooLarge`, `TarballTooManyEntries` (strict only) or
`TarballCorrupt`. Serve browsed files with `packageFileContentType` from `@tarlane/npm`,
which never returns an HTML or SVG type.

## Count downloads

`fetchDailyDownloads`, from the same Effect entry point, queries
[Analytics Engine](src/downloads.ts) and fills missing days with zero. Get the period
from `parseDownloadPeriod`.
