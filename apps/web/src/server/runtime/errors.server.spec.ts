import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';

import { isClientFacing, NotFound, Redirect, WebError } from './errors.server.ts';

describe('web errors', () => {
  it('carries the message of a client-facing error unchanged', () => {
    const error = new WebError({
      reason: 'forbidden',
      message: 'You need maintainer access to change this package.',
    });
    expect(error._tag).toBe('WebError');
    expect(error.message).toBe('You need maintainer access to change this package.');
    expect(error.clientFacing).toBe(true);
    expect(isClientFacing(error)).toBe(true);
  });

  it.effect('fails an effect with the error so callers can tag-match it', () =>
    Effect.gen(function* () {
      const recovered = yield* Effect.fail(
        new WebError({ reason: 'not_found', message: 'Missing.' }),
      ).pipe(Effect.catchTag('WebError', (error) => Effect.succeed(error.reason)));
      expect(recovered).toBe('not_found');
    }),
  );

  it('does not mark redirects or not-found as client-facing', () => {
    expect(isClientFacing(new Redirect({ to: '/login' }))).toBe(false);
    expect(isClientFacing(new NotFound())).toBe(false);
    expect(isClientFacing(new Error('plain'))).toBe(false);
  });
});
