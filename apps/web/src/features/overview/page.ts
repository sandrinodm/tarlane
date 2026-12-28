import type { PackageMetricsSummary } from '@/features/packages/inventory/model.ts';
import type { AuditEvent } from '@/features/registry/model.ts';
import type { H, Part } from '@/ui/document.ts';
import type { Load, Screen } from '@/ui/elements.ts';

import { coordinate } from '@/features/activity/coordinate.ts';
import { activityLane, describeEventType } from '@/features/activity/model.ts';
import {
  dockerTotalsHandler,
  listDockerImagesHandler,
} from '@/features/images/operations.server.ts';
import { listPackagesHandler } from '@/features/packages/inventory/operations.server.ts';
import { getRegistryManagementHandler } from '@/features/registry/operations.server.ts';
import { bytes, date, link, path, query } from '@/ui/elements.ts';
import { Effect } from 'effect';

/**
 * Seconds in one day of token lifetime.
 */
const DAY = 86_400;

/**
 * A scaled timeline of the actual events in the visible snapshot.
 */
function plot(h: H, events: Array<AuditEvent>, now: number) {
  const counts = Array.from({ length: 42 }, (_, index) => {
    const end = now - (41 - index) * 3600;
    return events.filter((event) => event.createdAt > end - 3600 && event.createdAt <= end).length;
  });
  const max = Math.max(...counts, 1);
  return h.figure.class('signal').children(
    h.figcaption.children(
      'Recent events',
      h.small.children('42 hours / latest ', String(events.length), ' records'),
    ),
    h.div.children(
      counts.map((count, i) =>
        h.i.attrs({
          title: String(41 - i) + ' hours ago · ' + String(count) + ' events',
          style: '--level:' + String(count / max),
        }),
      ),
    ),
  );
}

/**
 * Registry totals and the activity histogram share a single baseline.
 */
function inventory(
  h: H,
  metrics: PackageMetricsSummary,
  totals: Effect.Success<ReturnType<typeof dockerTotalsHandler>>,
  chart: Part,
) {
  const dockerBytes = totals.storageBytes;
  return h.div
    .class('inventory')
    .children(
      h.a
        .attr('href', '/npm/packages')
        .children(
          h.span.children('npm packages ↗'),
          h.strong.children(String(metrics.packageCount)),
          h.small.children(String(metrics.versionCount), ' versions'),
        ),
      h.a
        .attr('href', '/docker/images')
        .children(
          h.span.children('Docker repositories ↗'),
          h.strong.children(String(totals.repositories)),
          h.small.children(String(totals.tags), ' tags'),
        ),
      h.div.children(
        h.span.children('Stored artifacts'),
        h.strong.children(bytes(metrics.storageBytes + dockerBytes)),
        h.small.children('npm ', bytes(metrics.storageBytes), ' / Docker ', bytes(dockerBytes)),
      ),
      chart,
    );
}

/**
 * Combined inventory, recency and actionable exceptions.
 */
export const overview = Effect.fn('Dashboard.overview')(function* (
  url: URL,
  now: number,
): Load<Screen> {
  const [{ metrics }, images, management, totals] = yield* Effect.all(
    [
      listPackagesHandler({ limit: 1 }),
      listDockerImagesHandler(),
      getRegistryManagementHandler('overview'),
      dockerTotalsHandler(),
    ],
    { concurrency: 4 },
  );
  const failed = management.publishAttempts.filter((a) => a.status === 'failed');
  const due = management.tokens.filter(
    (t) => !t.revokedAt && t.expiresAt && t.expiresAt > now && t.expiresAt <= now + 14 * DAY,
  );
  const lane = url.searchParams.get('lane') ?? 'all';
  const events = management.auditEvents.filter((e) => lane === 'all' || activityLane(e) === lane);

  return {
    title: 'Overview',
    draw: (h) =>
      h.div.class('overview').children(
        inventory(h, metrics, totals, plot(h, management.auditEvents, now)),
        h.div.class('split').children(
          h.section.children(
            h.div
              .class('line')
              .children(
                h.h2.children('Recent activity'),
                h.nav
                  .class('filters')
                  .children(
                    ['all', 'npm', 'docker', 'dashboard'].map((key) =>
                      link(
                        h,
                        query(url, { lane: key }),
                        key === 'npm' ? key : key[0]?.toUpperCase() + key.slice(1),
                        lane === key ? 'on' : '',
                      ),
                    ),
                  ),
              ),
            events.length === 0 && h.p.class('empty').children('No matching events.'),
            events
              .slice(0, 12)
              .map((e) =>
                h.div
                  .class('event')
                  .children(
                    h.span.class('track', activityLane(e)).children(activityLane(e)),
                    h.div.children(
                      h.strong.children(describeEventType(e.eventType)),
                      h.small.children(e.actor ?? 'System'),
                    ),
                    coordinate(h, e),
                    date(h, e.createdAt),
                  ),
              ),
            link(h, '/audit-logs', 'All activity →'),
          ),
          h.aside.children(
            h.h2.children('Attention'),
            failed.length > 0 &&
              link(h, '/npm/releases', String(failed.length) + ' failed publishes →', 'attention'),
            due.length > 0 &&
              link(
                h,
                '/npm/tokens',
                String(due.length) + ' tokens expire within 14 days →',
                'attention',
              ),
            failed.length + due.length === 0 &&
              h.p
                .class('muted')
                .children('No failed publishes or upcoming expiries in recent records.'),
            h.h2.children('Quick actions'),
            link(h, '/npm/registry', 'Connect npm ↗'),
            link(h, '/docker/registry', 'Connect Docker ↗'),
            link(h, '/npm/tokens', 'Manage npm tokens ↗'),
            link(h, '/docker/tokens', 'Manage Docker tokens ↗'),
            h.h2.children('Latest pushes'),
            images
              .filter((i) => i.lastPushedAt)
              .toSorted((a, b) => (b.lastPushedAt ?? 0) - (a.lastPushedAt ?? 0))
              .slice(0, 4)
              .map((image) => link(h, path('/docker/images', image.name), image.name)),
            !images.some((i) => i.lastPushedAt) && h.small.children('No images pushed yet.'),
          ),
        ),
      ),
  };
});
