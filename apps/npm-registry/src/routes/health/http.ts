import { Effect } from 'effect';
import { HttpServerResponse } from 'effect/http';
import { HttpApiBuilder } from 'effect/http-api';

import { RegistryApi } from '../../api/api.ts';

/**
 * Handlers for the health group.
 *
 * `GET /-/ping` is intentionally unauthenticated by the route and storage-free (the registry-wide
 * gate still applies when the deployment requires auth), so deployment checks can verify that the
 * Worker itself is reachable.
 */
export const HealthHandlers = HttpApiBuilder.group(RegistryApi, 'health', (handlers) =>
  handlers.handle('getPing', () =>
    Effect.succeed(
      HttpServerResponse.raw(JSON.stringify({ ok: true }), {
        contentType: 'application/json',
        headers: { 'Cache-Control': 'no-store' },
      }),
    ),
  ),
);
