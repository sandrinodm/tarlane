import { expect, it } from '@effect/vitest';
import { testLogger } from '@tarlane/logger/testing';
import { requestLogFields } from '@tarlane/workers';
import { Cause, Effect, Schema } from 'effect';

it.effect('records callback failures without the callback query or OAuth credentials', () =>
  Effect.gen(function* () {
    const logger = testLogger('@tarlane/web');
    const request = new Request(
      'https://dashboard.example.com/api/auth/github/callback?code=secret-code&state=secret-state',
    );
    yield* Effect.logError(
      'auth callback failed',
      Cause.die(new Error('oauth exchange failed?code=secret-code&state=secret-state')),
    ).pipe(
      Effect.annotateLogs({
        ...requestLogFields(request),
        event: 'auth.callback.failed',
        provider: 'github',
        oauthState: 'secret-state',
        codeVerifier: 'secret-verifier',
      }),
      Effect.provide(logger.layer),
    );
    expect(logger.records).toMatchObject([
      {
        error: { message: expect.stringContaining('oauth exchange failed') },
        annotations: {
          event: 'auth.callback.failed',
          provider: 'github',
          path: '/api/auth/github/callback',
          oauthState: '<redacted>',
          codeVerifier: '<redacted>',
        },
      },
    ]);
    expect(
      yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(logger.records),
    ).not.toContain('secret-');
  }),
);
