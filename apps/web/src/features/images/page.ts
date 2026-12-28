import type { H } from '@/ui/document.ts';
import type { Context, Load, Screen } from '@/ui/elements.ts';

import { dockerAccess } from '@/features/access/page.ts';
import { getDockerRegistryGuideConfigHandler } from '@/features/setup/docker/operations.server.ts';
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
  query,
  rows,
  selectedTab,
  state,
  tabs,
} from '@/ui/elements.ts';
import { Effect } from 'effect';

import type { DockerImageDetail } from './model.ts';

import { getDockerImageDetailHandler, searchDockerImagesHandler } from './operations.server.ts';

/**
 * Inventory balances storage with the latest pull and push times.
 */
export const images = Effect.fn('Dashboard.images')(function* (url: URL): Load<Screen> {
  const search = url.searchParams.get('q')?.trim() ?? '';
  const after = url.searchParams.get('after');
  const { items: list, hasMore } = yield* searchDockerImagesHandler(
    after ? { search, after, updatedAt: Number(url.searchParams.get('at')) } : { search },
  );
  const last = list.at(-1);
  return {
    title: 'Images',
    draw: (h) =>
      h.div.children(
        h.div.class('line').children(
          h.form.class('lookup').children(
            field(h, 'q', 'Search all repositories', {
              value: search,
              type: 'search',
              required: false,
            }),
            h.button.children('Search'),
            (after || search) && link(h, url.pathname, 'Reset'),
          ),
          link(h, '/docker/registry', 'Connect Docker ↗'),
        ),
        rows(
          h,
          'repositories',
          ['Repository', 'Tags', 'Manifests', 'Storage', 'Access', 'Pushed', 'Pulled'],
          {
            body: list.map((i) => [
              link(h, path('/docker/images', i.name), i.name),
              String(i.tagCount),
              String(i.manifestCount),
              byteCell(h, i.storageBytes),
              state(h, i.visibility),
              date(h, i.lastPushedAt),
              date(h, i.lastPulledAt),
            ]),
            empty:
              search || after
                ? 'No repositories match this search.'
                : 'Push an image to see the repository here.',
          },
        ),
        hasMore &&
          last &&
          link(
            h,
            query(url, { after: last.name, at: String(last.updatedAt) }),
            'Older repositories →',
          ),
      ),
  };
});

/**
 * Without a registry host there is no command to copy. The rest of the page does not need one.
 */
function pullCommand(h: H, host: string | null, reference: string) {
  return host === null
    ? h.small.children('Configure DOCKER_REGISTRY_PUBLIC_URL to show the pull command.')
    : code(h, 'docker pull ' + host + '/' + reference);
}

/**
 * Tag commands always refer to the current registry and repository.
 */
function tags(h: H, url: URL, p: DockerImageDetail, host: string | null) {
  const repository = p.name;
  const write = p.viewerRole !== null;
  const last = p.tags.at(-1);
  return h.div.children(
    rows(h, 'tags', ['Tag', 'Digest', 'Updated', 'Actions'], {
      body: p.tags.map((t) => [
        t.tag,
        h.code.children(t.digest),
        date(h, t.updatedAt),
        fold(
          h,
          'Pull / manage',
          pullCommand(h, host, repository + ':' + t.tag),
          write &&
            p.deleteEnabled &&
            form(h, 'deleteDockerTag', 'Delete tag', {
              values: { repository, tag: t.tag },
              controls: [],
              danger: true,
            }),
        ),
      ]),
    }),
    h.div
      .class('line')
      .children(
        url.searchParams.has('before') && link(h, query(url, { before: '', time: '' }), '← Newest'),
        p.tagsHasMore &&
          last &&
          link(h, query(url, { before: last.tag, time: String(last.updatedAt) }), 'Older tags →'),
      ),
  );
}

/**
 * Manifest listing with keyset pagination and delete controls.
 */
function manifests(h: H, url: URL, p: DockerImageDetail, host: string | null) {
  const repository = p.name;
  const write = p.viewerRole !== null;
  const lastManifest = p.manifests.at(-1);
  return h.div.children(
    rows(h, 'manifests', ['Digest', 'Media type', 'Size', 'Created', 'Actions'], {
      empty: 'No manifests have been pushed.',
      body: p.manifests.map((m) => [
        h.code.children(m.digest),
        m.mediaType,
        byteCell(h, m.size),
        date(h, m.createdAt),
        m.deletedAt
          ? state(h, 'deleted')
          : fold(
              h,
              'Pull / manage',
              pullCommand(h, host, repository + '@' + m.digest),
              write &&
                p.deleteEnabled &&
                form(h, 'deleteDockerManifest', 'Delete manifest and linked tags', {
                  values: { repository, digest: m.digest },
                  controls: [],
                  danger: true,
                }),
            ),
      ]),
    }),
    h.div.class('line').children(
      url.searchParams.has('before') && link(h, query(url, { before: '', time: '' }), '← Newest'),
      p.manifestsHasMore &&
        lastManifest &&
        link(
          h,
          query(url, {
            before: lastManifest.digest,
            time: String(lastManifest.createdAt),
          }),
          'Older manifests →',
        ),
    ),
  );
}

/**
 * Builds the repository detail request input from the active tab and optional pagination cursor.
 */
function buildImageDetailInput(repository: string, tab: string | undefined, url: URL) {
  const before = url.searchParams.get('before');
  const rawTime = url.searchParams.get('time');
  const time = rawTime === null || rawTime.length === 0 ? Number.NaN : Number(rawTime);
  if (tab === 'tags' && before && Number.isSafeInteger(time)) {
    return { repository, tab, tagsBefore: { tag: before, updatedAt: time } };
  }

  if (tab === 'manifests' && before && Number.isSafeInteger(time)) {
    return { repository, tab, manifestsBefore: { digest: before, createdAt: time } };
  }

  if (tab === 'tags' || tab === 'manifests' || tab === 'pushes' || tab === 'access') {
    return { repository, tab };
  }

  return { repository, tab: 'tags' as const };
}

/**
 * Direct digest and tag reads, pull commands and scoped repository changes.
 */
export const image = Effect.fn('Dashboard.image')(function* (
  ctx: Context,
  repository: string,
): Load<Screen> {
  const { url } = ctx;
  const panels = ['tags', 'manifests', 'pushes', 'access'] as const;
  const tab = selectedTab(url, panels);
  const detailInput = buildImageDetailInput(repository, tab, url);
  const [p, config] = yield* Effect.all(
    [getDockerImageDetailHandler(detailInput), getDockerRegistryGuideConfigHandler()],
    { concurrency: 4 },
  );
  if (!p) {
    return yield* new NotFound();
  }

  const access =
    tab === 'access'
      ? yield* dockerAccess(repository, p.viewerRole === 'admin' || p.viewerRole === 'owner')
      : null;
  const host = config.registryUrl ? new URL(config.registryUrl).host : null;
  const write = p.viewerRole !== null;
  const next = p.visibility === 'public' ? 'private' : 'public';
  return {
    title: p.name,
    draw: (h) =>
      h.div.children(
        facts(h, {
          Visibility: state(h, p.visibility),
          Blobs: String(p.blobCount),
          Storage: bytes(p.storageBytes),
          'Last pull': date(h, p.lastPulledAt),
          Role: p.viewerRole ?? 'reader',
        }),
        p.description && h.p.children(p.description),
        write &&
          !p.deleteEnabled &&
          h.small.children('Image deletion is disabled by the registry operator.'),
        write &&
          (next === 'private' || p.viewerRole === 'admin') &&
          fold(
            h,
            'Visibility',
            form(h, 'setDockerRepositoryVisibility', 'Make ' + next, {
              values: { repository, visibility: next },
              controls: [],
              danger: true,
            }),
          ),
        tabs(h, url, panels),
        access?.(h),
        tab === 'tags' && tags(h, url, p, host),
        tab === 'manifests' && manifests(h, url, p, host),
        tab === 'pushes' &&
          rows(h, 'pushes', ['Reference', 'Status', 'Started', 'Finished'], {
            empty: 'No push attempts recorded.',
            body: p.pushAttempts.map((a) => [
              a.reference,
              state(h, a.status),
              date(h, a.startedAt),
              date(h, a.finishedAt),
            ]),
          }),
      ),
  };
});
