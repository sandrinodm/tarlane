import { Effect } from 'effect';

import { requireToken } from '../../auth/tokens.ts';
import { noStoreCacheHeaders } from '../../http/cache.ts';

/**
 * Handles `GET /-/whoami`: the username attached to the bearer token.
 */
export const handleWhoami = requireToken.pipe(
  Effect.map(
    (token) =>
      new Response(JSON.stringify({ username: token.name }), {
        status: 200,
        headers: noStoreCacheHeaders(),
      }),
  ),
);
