import { Schema } from 'effect';

/**
 * Minimal health-check response for `GET /-/ping`.
 *
 * Npm-compatible tooling expects a cheap unauthenticated endpoint that proves the registry Worker
 * is reachable without touching D1 or R2.
 */
export const PingResponse = Schema.Struct({
  /**
   * Constant readiness flag indicating the registry Worker answered the request.
   */
  ok: Schema.Literal(true).annotate({
    description: 'Always `true`; failures use the standard error envelope instead.',
  }),
}).annotate({ identifier: 'PingResponse' });
