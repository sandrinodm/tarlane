import type { PackageDetail } from '@/features/packages/detail/model.ts';
import type { H } from '@/ui/document.ts';

import { field, fold, form, link, path, query, rows, state } from '@/ui/elements.ts';

/**
 * Move between pages of versions, newest first.
 */
export function versionPages(h: H, url: URL, p: PackageDetail) {
  return h.div.class('line').children(
    url.searchParams.has('before') && link(h, query(url, { before: '', time: '' }), '← Newest'),
    p.olderVersions &&
      link(
        h,
        query(url, {
          before: p.olderVersions.version,
          time: String(p.olderVersions.createdAt),
        }),
        'Older versions →',
      ),
  );
}

/**
 * Require a reason before removing an individual version or the full package.
 */
export function removePackage(
  h: H,
  p: PackageDetail,
  item?: PackageDetail['operation']['versions'][number],
) {
  // An empty version targets the whole package.
  const target = { packageName: p.name, version: item?.version ?? '' };
  const subject = item?.version ?? p.name;
  return h.div.children(
    p.viewerRole !== null &&
      item?.quarantinePending &&
      form(h, 'finishPackageYank', 'Finish yank', { values: target, danger: true }),
    p.viewerRole !== null &&
      (!item || item.status === 'active') &&
      form(h, 'yankPackageVersion', 'Yank ' + subject, {
        // Tells this form apart from an older page whose finish form submitted the same action.
        values: { ...target, intent: 'yank' },
        controls: [field(h, 'reason', 'Reason')],
        danger: true,
      }),
    p.viewerRole === 'admin' &&
      form(h, 'purgePackage', 'Permanently purge ' + subject, {
        values: target,
        controls: [
          field(h, 'reason', 'Reason'),
          field(h, 'resource', 'Type ' + p.name + ' to confirm permanent removal'),
        ],
        danger: true,
      }),
  );
}

/**
 * Only include mutations the viewer can perform.
 */
export function versionTable(h: H, p: PackageDetail) {
  return rows(h, 'versions', ['Version', 'Tags', 'State', 'Actions'], {
    body: p.operation.versions.map((v) => [
      v.status === 'active'
        ? link(
            h,
            path('/npm/packages', p.name) + '?tab=files&version=' + encodeURIComponent(v.version),
            v.version,
          )
        : v.version,
      Object.entries(p.distTags)
        .filter(([, version]) => version === v.version)
        .map(([name]) => name)
        .join(', '),
      h.div.children(
        state(h, v.status),
        h.small.children(v.deprecated),
        v.quarantinePending && h.small.children('Quarantine pending'),
      ),
      p.viewerRole !== null &&
        (v.status === 'active' || v.quarantinePending || p.viewerRole === 'admin') &&
        fold(
          h,
          'Manage',
          v.status === 'active' &&
            form(h, 'deprecatePackageVersion', 'Save deprecation', {
              values: { packageName: p.name, version: v.version },
              controls: [
                field(h, 'message', 'Deprecation message · clear to restore', {
                  value: v.deprecated ?? '',
                  type: 'text',
                  required: false,
                }),
              ],
            }),
          removePackage(h, p, v),
        ),
    ]),
  });
}
