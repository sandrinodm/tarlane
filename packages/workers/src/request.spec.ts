import { afterEach, describe, expect, it, vi } from '@effect/vitest';
import { Cause, Effect, Logger, References } from 'effect';

import { BackgroundWork, clientIpAddress, requestLogFields, runInBackground } from './request.ts';

describe('request helpers', () => {
  it('reads CF-Connecting-IP and ignores X-Forwarded-For when CF-Connecting-IP is absent', () => {
    expect(
      clientIpAddress(
        new Request('https://registry.test/', {
          headers: {
            'CF-Connecting-IP': ' 203.0.113.9 ',
            'X-Forwarded-For': '198.51.100.1, 10.0.0.1',
          },
        }),
      ),
    ).toBe('203.0.113.9');
    expect(
      clientIpAddress(
        new Request('https://registry.test/', {
          headers: { 'X-Forwarded-For': '198.51.100.1, 10.0.0.1' },
        }),
      ),
    ).toBeNull();
    expect(
      clientIpAddress(
        new Request('https://registry.test/', {
          headers: { 'CF-Connecting-IP': '   ', 'X-Forwarded-For': '198.51.100.1' },
        }),
      ),
    ).toBeNull();
  });

  it('omits query strings from logged paths', () => {
    expect(requestLogFields(new Request('https://registry.test/v2/token?secret=1'))).toMatchObject({
      method: 'GET',
      path: '/v2/token',
    });
  });
});

describe('runInBackground', () => {
  it.effect('logs background failures and defects instead of dropping them', () =>
    Effect.gen(function* () {
      const pending: Array<Promise<unknown>> = [];
      const logged: Array<{
        message: unknown;
        level: string;
        cause: Cause.Cause<unknown>;
        event: unknown;
      }> = [];
      const logger = Logger.make<unknown, void>(({ message, logLevel, cause, fiber }) => {
        const { event } = fiber.getRef(References.CurrentLogAnnotations);
        logged.push({ message, level: logLevel, cause, event });
      });
      yield* Effect.all(
        [runInBackground(Effect.fail('boom')), runInBackground(Effect.die(new Error('defect')))],
        {
          concurrency: 1,
        },
      ).pipe(
        Effect.provideService(BackgroundWork, { waitUntil: (promise) => pending.push(promise) }),
        Effect.provide(Logger.layer([logger])),
      );
      yield* Effect.forEach(pending, (promise) => Effect.promise(() => promise), {
        concurrency: 2,
      });

      expect(logged.map((entry) => entry.level)).toEqual(['Warn', 'Warn']);
      expect(logged.map((entry) => entry.message)).toEqual([
        ['background work failed'],
        ['background work failed'],
      ]);
      expect(logged.map((entry) => entry.event)).toEqual([
        'background.work.failed',
        'background.work.failed',
      ]);
      expect(logged.map((entry) => Cause.squash(entry.cause))).toEqual([
        'boom',
        new Error('defect'),
      ]);
    }),
  );

  it.effect('settles interrupted work without logging it', () =>
    Effect.gen(function* () {
      const pending: Array<Promise<unknown>> = [];
      const logged: Array<unknown> = [];
      const logger = Logger.make<unknown, void>(({ message }) => {
        logged.push(message);
      });
      yield* runInBackground(Effect.interrupt).pipe(
        Effect.provideService(BackgroundWork, { waitUntil: (promise) => pending.push(promise) }),
        Effect.provide(Logger.layer([logger])),
      );
      expect(pending).toHaveLength(1);
      yield* Effect.forEach(pending, (promise) => Effect.promise(() => promise), {
        concurrency: 1,
      });
      expect(logged).toEqual([]);
    }),
  );
});

describe('BackgroundWork.fromExecutionContext', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps the rejected value out of the console when no reporter is given', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    BackgroundWork.fromExecutionContext(undefined).waitUntil(
      Promise.reject(new Error('npm_secret')),
    );
    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledTimes(1);
    });
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain('background.work.failed');
    expect(line).not.toContain('npm_secret');
  });

  it.effect('reports rejected promises instead of leaving them unhandled', () =>
    Effect.gen(function* () {
      const registered: Array<Promise<unknown>> = [];
      const reported: Array<unknown> = [];
      const background = BackgroundWork.fromExecutionContext(
        { waitUntil: (promise) => registered.push(promise) },
        (error) => reported.push(error),
      );
      const failure = new Error('cache fill failed');
      background.waitUntil(Promise.reject(failure));
      yield* Effect.forEach(registered, (promise) => Effect.promise(() => promise), {
        concurrency: 2,
      });

      expect(registered).toHaveLength(1);
      expect(reported).toEqual([failure]);
    }),
  );

  it.effect('keeps the guarded promise settled when the reporter throws', () =>
    Effect.gen(function* () {
      const registered: Array<Promise<unknown>> = [];
      const background = BackgroundWork.fromExecutionContext(
        { waitUntil: (promise) => registered.push(promise) },
        () => {
          throw new Error('logger unavailable');
        },
      );
      background.waitUntil(Promise.reject(new Error('boom')));

      expect(
        yield* Effect.forEach(registered, (promise) => Effect.promise(() => promise), {
          concurrency: 2,
        }),
      ).toEqual([undefined]);
    }),
  );
});
