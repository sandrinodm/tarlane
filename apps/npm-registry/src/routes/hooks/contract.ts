import { Schema } from 'effect';

import { REDACTED_HOOK_SECRET } from '../../packages/hooks/index.ts';
import { HookUpdateInput } from '../../packages/hooks/input.ts';

/**
 * Input of `POST /-/npm/v1/hooks/hook`: the same schema the handler decodes with.
 */
export { HookInput as HookBody } from '../../packages/hooks/input.ts';

/**
 * Input of `PUT /-/npm/v1/hooks/hook/:id` (`npm hook update`): both fields are optional and an
 * absent or empty one keeps the stored value.
 */
export const HookUpdateBody = HookUpdateInput.annotate({ identifier: 'HookUpdateBody' });

/**
 * One webhook in npm's shape.
 */
export const Hook = Schema.Struct({
  /**
   * Unique identifier of the webhook subscription.
   */
  id: Schema.String,

  /**
   * Owner username or token label associated with the webhook.
   */
  username: Schema.String,

  /**
   * Target package name or scope watched by the webhook.
   */
  name: Schema.String,

  /**
   * HTTPS destination URL that receives webhook deliveries.
   */
  endpoint: Schema.String,

  /**
   * Fixed redacted placeholder returned in place of the write-only signing secret.
   */
  secret: Schema.Literal(REDACTED_HOOK_SECRET).annotate({
    description: 'The signing secret is write-only. Responses contain a fixed placeholder.',
  }),

  /**
   * Target category watched by the webhook (`package` or `scope`).
   */
  type: Schema.Literals(['package', 'scope']),

  /**
   * ISO timestamp when the webhook was created.
   */
  created: Schema.String,

  /**
   * ISO timestamp when the webhook was last updated.
   */
  updated: Schema.String,

  /**
   * Whether the webhook has been soft-deleted.
   */
  deleted: Schema.Boolean,

  /**
   * Whether a delivery was attempted at least once, successful or not.
   */
  delivered: Schema.Boolean,

  /**
   * ISO timestamp of the last delivery attempt, or null if never delivered.
   */
  last_delivery: Schema.NullOr(Schema.String),

  /**
   * HTTP status code returned by the most recent delivery attempt.
   */
  response_code: Schema.Finite,

  /**
   * Lifecycle state of the webhook subscription.
   */
  status: Schema.Literal('active'),
}).annotate({ identifier: 'Hook' });

/**
 * Page of hooks.
 */
export const HookListResponse = Schema.Struct({
  /**
   * Webhook entries on the requested page.
   */
  objects: Schema.Array(Hook),

  /**
   * Total count of matching webhooks across all pages.
   */
  total: Schema.Finite,

  /**
   * Pagination links such as `next` when additional pages exist.
   */
  urls: Schema.Record(Schema.String, Schema.String),
}).annotate({ identifier: 'HookListResponse' });
