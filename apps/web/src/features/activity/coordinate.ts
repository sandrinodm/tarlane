import type { AuditEvent } from '@/features/registry/model.ts';
import type { H } from '@/ui/document.ts';

import { activityLane, eventCoordinate } from '@/features/activity/model.ts';
import { link, path } from '@/ui/elements.ts';

/**
 * Link directly to an artifact when the event records a coordinate.
 */
export function coordinate(h: H, e: AuditEvent) {
  const text = eventCoordinate(e);
  if (!e.packageName || !text) {
    if (e.targetType === 'workload' && e.targetId) {
      return link(h, path('/workloads', e.targetId), 'Workload →');
    }

    return h.span;
  }

  return link(
    h,
    path(activityLane(e) === 'docker' ? '/docker/images' : '/npm/packages', e.packageName),
    text,
    'mono',
  );
}
