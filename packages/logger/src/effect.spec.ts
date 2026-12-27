import { describe, expect, it } from '@effect/vitest';
import { Cause, Effect, Schema } from 'effect';

import { testLogger } from './testing.ts';

/**
 * Tagged error carrying a driver failure, like the shared D1 and R2 errors.
 */
class StorageFailure extends Schema.TaggedError<StorageFailure>()('StorageFailure', {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {}

describe('structured Effect records', () => {
  it.effect('keeps the failure tag and event', () =>
    Effect.gen(function* () {
      const logger = testLogger('@tarlane/docker-registry');
      const failure = new StorageFailure({ operation: 'put', cause: new Error('R2 unavailable') });
      yield* Effect.logError('request failed', Cause.fail(failure)).pipe(
        Effect.annotateLogs({ event: 'request.failed' }),
        Effect.provide(logger.layer),
      );
      expect(logger.records).toMatchObject([
        {
          service: '@tarlane/docker-registry',
          annotations: { event: 'request.failed' },
          error: { kind: 'fail', tag: 'StorageFailure' },
        },
      ]);
    }),
  );

  it.effect('keeps both reasons when a request and its cleanup fail', () =>
    Effect.gen(function* () {
      const logger = testLogger('@tarlane/docker-registry');
      const cause = Cause.combine(
        Cause.fail(new Error('upload failed')),
        Cause.die(new Error('cleanup crashed')),
      );
      yield* Effect.logError('request failed', cause).pipe(
        Effect.annotateLogs({ event: 'request.failed' }),
        Effect.provide(logger.layer),
      );
      expect(logger.records[0]?.error?.message).toContain('upload failed');
      expect(logger.records[0]?.cause).toContain('upload failed');
      expect(logger.records[0]?.cause).toContain('cleanup crashed');
    }),
  );

  it.effect('masks nested credentials, bind parameters and registry tokens in defects', () =>
    Effect.gen(function* () {
      const logger = testLogger('@tarlane/npm-registry');
      const token = 'npm_0123456789abcdefghijklmno';
      yield* Effect.logError('request failed', Cause.die(new Error('Rejected ' + token))).pipe(
        Effect.annotateLogs({
          event: 'request.failed',
          db: { params: ['secret-bind'] },
          headers: { authorization: 'Bearer secret-header', 'npm-otp': 'secret-otp' },
        }),
        Effect.provide(logger.layer),
      );
      expect(logger.records[0]?.error?.message).toBe('Rejected <redacted>');
      expect(
        yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(logger.records),
      ).not.toMatch(/secret-|npm_012345/);
    }),
  );

  it.effect('masks OAuth parameters in URLs and form bodies but keeps error codes', () =>
    Effect.gen(function* () {
      const logger = testLogger('@tarlane/web');
      const lines = [
        ['https://app.test/cb?code=secret&state=secret', 'https://app.test/cb?code=*&state=*'],
        ['code=secret&state=secret', 'code=*&state=*'],
        ['body: state=secret&code=secret', 'body: state=*&code=*'],
        ['got id_token=secret and access_token=secret', 'got id_token=* and access_token=*'],
        ['upstream failed with code=500', 'upstream failed with code=500'],
      ] as const;
      yield* Effect.forEach(
        lines,
        ([input]) =>
          Effect.logInfo(input).pipe(Effect.annotateLogs({ event: 'auth.callback.received' })),
        { concurrency: 1, discard: true },
      ).pipe(Effect.provide(logger.layer));
      expect(logger.records.map((record) => record.message)).toEqual(
        lines.map(([, expected]) => expected.replaceAll('*', '<redacted>')),
      );
    }),
  );
});
