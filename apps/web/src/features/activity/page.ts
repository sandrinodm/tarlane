import type { Load, Screen } from '@/ui/elements.ts';

import { coordinate } from '@/features/activity/coordinate.ts';
import { describeEventType } from '@/features/activity/model.ts';
import { getAuditEventsHandler } from '@/features/registry/operations.server.ts';
import { code, date, fold, rows } from '@/ui/elements.ts';
import { cursor, older } from '@/ui/pagination.ts';
import { Effect } from 'effect';

/**
 * Auditable detail with the server-redacted payload available on demand.
 */
export const activity = Effect.fn('Dashboard.activity')(function* (
  url: URL,
  docker: boolean,
): Load<Screen> {
  const { events, hasMore } = yield* getAuditEventsHandler(
    docker ? { ...cursor(url), lane: 'docker' } : cursor(url),
  );
  return {
    title: docker ? 'Docker activity' : 'Activity',
    draw: (h) =>
      h.div.children(
        rows(h, 'events', ['Time', 'Event', 'Actor', 'Resource', 'Details'], {
          body: events.map((e) => [
            date(h, e.createdAt),
            describeEventType(e.eventType),
            e.actor ?? e.actorType,
            coordinate(h, e),
            fold(
              h,
              'Inspect',
              h.p.children(e.ipAddress ?? '—', ' · ', e.userAgent ?? '—'),
              code(h, e.payloadJson),
            ),
          ]),
        }),
        older(h, url, hasMore, events.at(-1)),
      ),
  };
});
