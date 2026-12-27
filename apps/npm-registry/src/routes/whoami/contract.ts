import { Schema } from 'effect';

/**
 * Response returned by the npm whoami compatibility route.
 *
 * The npm CLI only requires `username`; registry-specific extensions are intentionally omitted.
 */
export const WhoamiResponse = Schema.Struct({
  /**
   * Authenticated registry username or token display name.
   */
  username: Schema.String.annotate({
    description: 'Authenticated registry username or token display name.',
  }),
}).annotate({ identifier: 'WhoamiResponse' });
