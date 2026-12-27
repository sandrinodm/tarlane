import type { hookDeliveries, hooks } from '@tarlane/db';

import type { JsonRecord } from '../../runtime/json.ts';

/**
 * Hook row as stored.
 */
export type HookRow = typeof hooks.Type;

/**
 * Pending delivery row as stored.
 */
export type DeliveryRow = typeof hookDeliveries.Type;

/**
 * Prepared data shared by all deliveries of one change.
 */
export type ChangeData = {
  /**
   * Scope of the changed package, or null for unscoped packages.
   */
  scope: string | null;

  /**
   * Package visibility used to authorize the delivery.
   */
  visibility: 'public' | 'private';

  /**
   * Packument sent as the payload, or null when there is none.
   */
  payload: JsonRecord | null;
};
