import type { BodyTooLarge } from '@tarlane/workers';

import { BodyUnreadable, readBodyBytes } from '@tarlane/workers';
import { Effect } from 'effect';

/**
 * Reads a request body into memory under a size cap, the way both Docker routes that buffer a body
 * need it.
 *
 * The cap applies to a declared `Content-Length` (parsed with `Number()`, the unread body is
 * cancelled) and to the bytes actually streamed. A body that cannot be read at all, whether the
 * stream fails or was already consumed or locked before the route ran, is `BodyUnreadable`: the
 * shared reader raises that last case as a defect, and the registry has always answered it with a
 * client error instead of a 500.
 */
export function readRequestBody(
  request: Request,
  maxBytes: number,
): Effect.Effect<Uint8Array, BodyTooLarge | BodyUnreadable> {
  return readBodyBytes(request, maxBytes, {
    declaredLength: 'number',
    cancelOnDeclaredOverflow: true,
  }).pipe(Effect.catchDefect((cause) => Effect.fail(new BodyUnreadable({ cause }))));
}
