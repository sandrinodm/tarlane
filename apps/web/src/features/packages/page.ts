import type { PackageDetail } from '@/features/packages/detail/model.ts';
import type { H, Page } from '@/ui/document.ts';
import type { Context, Load, Screen } from '@/ui/elements.ts';

import { npmAccess } from '@/features/access/page.ts';
import { getPackageDetailHandler } from '@/features/packages/detail/operations.server.ts';
import {
  browsePackageFilesHandler,
  getPackageDownloadsHandler,
} from '@/features/packages/files/operations.server.ts';
import { listPackagesHandler } from '@/features/packages/inventory/operations.server.ts';
import { NotFound } from '@/server/runtime/errors.server.ts';
import {
  byteCell,
  bytes,
  code,
  date,
  facts,
  field,
  fold,
  form,
  link,
  path,
  pick,
  query,
  rows,
  section,
  selectedTab,
  state,
  tabs,
} from '@/ui/elements.ts';
import { Effect } from 'effect';

import { readme } from './readme.ts';
import { removePackage, versionPages, versionTable } from './versions.ts';

/**
 * Package inventory with an explicit scope for the local search.
 */
export const packages = Effect.fn('Dashboard.packages')(function* (url: URL): Load<Screen> {
  const search = url.searchParams.get('q')?.trim() ?? '';
  const after = url.searchParams.get('after');
  const filters = { search, limit: 100 };
  const result = yield* listPackagesHandler(
    after ? { ...filters, after, updatedAt: Number(url.searchParams.get('at')) } : filters,
  );
  const last = result.packages.at(-1);
  return {
    title: 'Packages',
    draw: (h) =>
      h.div.children(
        facts(h, {
          'All packages': String(result.metrics.packageCount),
          Versions: String(result.metrics.versionCount),
          Storage: bytes(result.metrics.storageBytes),
        }),
        h.div.class('line').children(
          h.form.class('lookup').children(
            field(h, 'q', 'Search all packages', {
              value: search,
              type: 'search',
              required: false,
            }),
            h.button.children('Search'),
            (after || search) && link(h, url.pathname, 'Reset'),
          ),
          link(h, '/npm/registry', 'Connect npm ↗'),
        ),
        rows(h, 'packages', ['Package', 'Latest', 'Organization', 'Access', 'Updated'], {
          body: result.packages.map((p) => [
            h.div.children(
              link(h, path('/npm/packages', p.name), p.name),
              h.small.children(p.description ?? ''),
            ),
            p.latestVersion ?? '—',
            p.organization
              ? link(h, path('/npm/organizations', p.organization.slug), p.organization.scope)
              : '—',
            state(h, p.visibility),
            date(h, p.updatedAt),
          ]),
          empty:
            search || after
              ? 'No packages match this search.'
              : 'Publish your first package to see it here.',
        }),
        result.hasMore &&
          last &&
          link(h, query(url, { after: last.name, at: String(last.updatedAt) }), 'Older packages →'),
      ),
  };
});

/**
 * Inactive versions cannot be tagged or downloaded.
 */
function activeVersions(p: PackageDetail) {
  return p.operation.versions.filter((v) => v.status === 'active').map((v) => v.version);
}

/**
 * Select what the package query reads for the current tab.
 */
function detailInput(url: URL, packageName: string, tab: string | undefined) {
  const before = url.searchParams.get('before');
  const time = Number(url.searchParams.get('time') || Number.NaN);
  const version = url.searchParams.get('version');
  const versionsBefore =
    before && Number.isSafeInteger(time) ? { version: before, createdAt: time } : undefined;
  const includeVersion = tab === 'files' && version ? version : undefined;
  return { packageName, tab, versionsBefore, includeVersion };
}

/**
 * Load file content only on the explicit file subview.
 */
const files = Effect.fn('Dashboard.files')(function* (url: URL, p: PackageDetail): Load<Page> {
  const versions = activeVersions(p);
  const requested = url.searchParams.get('version');
  if (requested !== null && !versions.includes(requested)) {
    return (h) =>
      h.div.children(
        h.p.class('notice').children('Version ', requested || '(empty)', ' is unavailable.'),
        link(h, query(url, { version: '', file: '' }), 'Browse available versions'),
      );
  }

  const version = requested ?? versions.find((v) => v === p.latestVersion) ?? versions[0];
  if (!version) {
    return (h) => h.p.children('No version selected.');
  }

  const data = { packageName: p.name, version };
  const file = url.searchParams.get('file');
  const { entries, contents } = yield* browsePackageFilesHandler(
    file ? { ...data, path: file } : data,
  );
  return (h) =>
    h.div.children(
      h.form.class('lookup').children(
        h.input.attrs({ type: 'hidden', name: 'tab', value: 'files' }),
        pick(h, 'version', 'Version', {
          choices: versions,
          value: version,
        }),
        h.button.children('Browse'),
      ),
      versionPages(h, url, p),
      file &&
        section(
          h,
          file,
          contents?.text !== null && contents?.text !== undefined
            ? code(h, contents.text)
            : 'Binary or unavailable file.',
          contents?.truncated && h.p.children('Preview truncated.'),
          link(h, query(url, { file: '' }), 'Close preview'),
        ),
      rows(h, 'files', ['File', 'Size'], {
        body: (entries ?? []).map((entry) => [
          entry.type === 'file'
            ? link(h, query(url, { version, file: entry.path }), entry.path)
            : entry.path,
          byteCell(h, entry.size),
        ]),
      }),
    );
});

/**
 * Only editable versions are offered as tag targets.
 */
function packageTags(h: H, p: PackageDetail) {
  const versions = activeVersions(p);
  const canEdit = p.viewerRole !== null;
  const data = { packageName: p.name };
  return h.div.children(
    canEdit &&
      versions.length > 0 &&
      fold(
        h,
        'Assign a tag',
        form(h, 'setDistTag', 'Save tag', {
          values: data,
          controls: [field(h, 'tag', 'Name'), pick(h, 'version', 'Version', { choices: versions })],
        }),
      ),
    rows(h, 'tags', ['Tag', 'Version', 'Actions'], {
      body: Object.entries(p.distTags).map(([tag, version]) => [
        tag,
        version,
        canEdit &&
          tag !== 'latest' &&
          fold(
            h,
            'Remove',
            form(h, 'deleteDistTag', 'Delete tag', {
              values: { ...data, tag },
              controls: [],
              danger: true,
            }),
          ),
      ]),
    }),
  );
}

/**
 * Render package metadata, installation and the README without exposing the full manifest.
 */
function packageOverview(
  h: H,
  p: PackageDetail,
  downloads: Effect.Success<ReturnType<typeof getPackageDownloadsHandler>> | null,
) {
  const canEdit = p.viewerRole !== null;
  const data = { packageName: p.name };
  const next = p.visibility === 'private' ? 'public' : 'private';
  return h.div.class('split').children(
    h.article.children(code(h, 'npm install ' + p.name), readme(h, p.latest?.readme.content ?? '')),
    h.aside.children(
      h.h2.children('Downloads'),
      downloads?.configured && downloads.available
        ? fold(
            h,
            downloads.lastWeek + ' this week · ' + downloads.lastMonth + ' this month',
            rows(h, 'days', ['Day', 'Downloads'], {
              body: downloads.days.map((d) => [d.day, String(d.downloads)]),
            }),
          )
        : h.small.children('Download statistics unavailable.'),
      h.h2.children('Dependencies'),
      ...(
        ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const
      ).map((key) =>
        fold(
          h,
          key,
          rows(h, 'dependencies', ['Package', 'Version'], {
            body: Object.entries(p.latest?.[key] ?? {}).map(([name, version]) => [name, version]),
          }),
        ),
      ),
      fold(h, 'Manifest', code(h, JSON.stringify(p.latest?.manifestSummary ?? {}, null, 2))),
      canEdit &&
        fold(
          h,
          'Settings',
          (next === 'private' || p.viewerRole === 'admin') &&
            form(h, 'setPackageVisibility', 'Make ' + next, {
              values: { ...data, visibility: next },
              controls: [],
              danger: true,
            }),
          removePackage(h, p),
        ),
    ),
  );
}

/**
 * A registry detail page loads only the selected tab.
 */
export const packageDetail = Effect.fn('Dashboard.packageDetail')(function* (
  { url }: Context,
  packageName: string,
): Load<Screen> {
  const data = { packageName };
  const panels = ['package', 'tags', 'versions', 'files', 'access'];
  const tab = selectedTab(url, panels);
  const p = yield* getPackageDetailHandler(detailInput(url, packageName, tab));
  if (!p) {
    return yield* new NotFound();
  }

  const access = tab === 'access' ? yield* npmAccess(data) : null;
  const tree = tab === 'files' ? yield* files(url, p) : null;
  const downloads = tab === 'package' ? yield* getPackageDownloadsHandler(data) : null;
  return {
    title: p.name,
    draw: (h) =>
      h.div.children(
        h.p.children(p.latest?.description ?? ''),
        facts(h, {
          Latest: p.latestVersion,
          Visibility: state(h, p.visibility),
          License: p.latest?.license,
          Role: p.viewerRole ?? 'reader',
        }),
        tabs(h, url, panels),
        access?.(h),
        tree?.(h),
        tab === 'versions' && versionTable(h, p),
        tab === 'tags' && packageTags(h, p),
        (tab === 'versions' || tab === 'tags') && versionPages(h, url, p),
        tab === 'package' && packageOverview(h, p, downloads),
      ),
  };
});
