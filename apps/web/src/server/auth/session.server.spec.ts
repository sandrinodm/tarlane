import { testEnv } from '@/test/runtime.ts';
import { it as effectIt } from '@effect/vitest';
import { Cause, Effect, Layer } from 'effect';
import { describe, expect, it, vi } from 'vite-plus/test';

import type { Env } from '../env.server.ts';
import type { AppSessionData } from './session.server.ts';

import { WebConfig } from '../runtime/config.server.ts';
import { CookieJar, Cookies } from '../runtime/request.server.ts';
import { deriveSecretKey } from './keys.server.ts';
import { readSessionCookie, Session, signSessionData } from './session.server.ts';

/**
 * Writes a session through the Session service and returns the cookie write it produced.
 */
const writtenSessionCookie = (env: Partial<Env>) =>
  Effect.gen(function* () {
    const jar = yield* CookieJar;
    yield* (yield* Session).update({ sessionId: 'opaque-token' });

    return jar.written[0];
  }).pipe(Effect.provide(sessionLayer(env)));

/**
 * Imports a raw HMAC-SHA256 signing key for cookie unit tests.
 */
const importRawSessionKey = (secret: string) =>
  crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );

describe('dashboard session config', () => {
  it('stores the opaque session identifier as sessionId', () => {
    const data = { sessionId: 'opaque-token' } satisfies AppSessionData;
    expect(data.sessionId).toBe('opaque-token');
  });

  effectIt.effect('uses the hardcoded cookie name with the configured secret and ttl', () =>
    Effect.gen(function* () {
      const write = yield* writtenSessionCookie({
        SESSION_SECRET: 'a'.repeat(32),
        SESSION_ABSOLUTE_LIFETIME_SECONDS: '3600',
        SESSION_IDLE_LIFETIME_SECONDS: '900',
      });
      const key = yield* Effect.promise(() =>
        deriveSecretKey('a'.repeat(32), 'session-cookie', 'HMAC'),
      );

      expect(write).toMatchObject({
        action: 'set',
        name: '__Host-tarlane_auth',
        options: { httpOnly: true, path: '/', sameSite: 'lax', secure: true, maxAge: 3600 },
      });
      // The cookie is signed with the key derived from the configured secret.
      yield* Effect.promise(async () =>
        expect(readSessionCookie(write?.value, key)).resolves.toEqual({
          sessionId: 'opaque-token',
        }),
      );
    }),
  );

  effectIt.effect('falls back to one hour when the absolute lifetime is missing', () =>
    Effect.gen(function* () {
      const write = yield* writtenSessionCookie({ SESSION_SECRET: 'a'.repeat(32) });
      expect(write?.options.maxAge).toBe(3600);
    }),
  );

  effectIt.effect('falls back to one hour when the absolute lifetime is invalid', () =>
    Effect.gen(function* () {
      const write = yield* writtenSessionCookie({
        SESSION_SECRET: 'a'.repeat(32),
        SESSION_ABSOLUTE_LIFETIME_SECONDS: 'invalid',
        SESSION_IDLE_LIFETIME_SECONDS: '900',
      });
      expect(write?.options.maxAge).toBe(3600);
    }),
  );

  effectIt.effect('rejects secrets shorter than the Start session minimum', () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(
        Effect.sandbox(
          writtenSessionCookie({
            SESSION_SECRET: 'too-short',
            SESSION_ABSOLUTE_LIFETIME_SECONDS: '3600',
            SESSION_IDLE_LIFETIME_SECONDS: '900',
          }),
        ),
      );
      expect(String(Cause.squash(failure))).toContain(
        'SESSION_SECRET must be at least 32 characters',
      );
    }),
  );
});

describe('signed session cookies', () => {
  it('round-trips signed session data', async () => {
    const signingKey = await importRawSessionKey('a'.repeat(32));
    const value = await signSessionData({ sessionId: 'opaque-token' }, signingKey);
    expect(value.startsWith('v1.')).toBe(true);
    await expect(readSessionCookie(value, signingKey)).resolves.toEqual({
      sessionId: 'opaque-token',
    });
  });

  it('rejects values signed with another secret', async () => {
    const value = await signSessionData(
      { sessionId: 'opaque-token' },
      await importRawSessionKey('a'.repeat(32)),
    );
    await expect(
      readSessionCookie(value, await importRawSessionKey('b'.repeat(32))),
    ).resolves.toEqual({});
  });

  it('rejects tampered payloads', async () => {
    const signingKey = await importRawSessionKey('a'.repeat(32));
    const [version, , signature] = (
      await signSessionData({ sessionId: 'opaque-token' }, signingKey)
    ).split('.');
    const forged = btoa('{"sessionId":"someone-else"}').replace(/=+$/, '');
    await expect(
      readSessionCookie(`${version}.${forged}.${signature}`, signingKey),
    ).resolves.toEqual({});
  });

  it('ignores missing and malformed cookies', async () => {
    const signingKey = await importRawSessionKey('a'.repeat(32));
    await expect(readSessionCookie(undefined, signingKey)).resolves.toEqual({});
    await expect(readSessionCookie('not-a-session', signingKey)).resolves.toEqual({});
    await expect(readSessionCookie('v1.***.***', signingKey)).resolves.toEqual({});
  });
});

describe('session cookie format (fixed vectors)', () => {
  // Produced by `signSessionData` with a key from `deriveSecretKey(secret, 'session-cookie',
  // 'HMAC')`, so these vectors pin the bytes the Session service must keep producing.
  const vectorSecret = '0123456789abcdef0123456789abcdef';
  const vectorWithSession =
    'v1.eyJzZXNzaW9uSWQiOiJvcGFxdWUtdG9rZW4tMSJ9.jdh9IGMtEP5q0Je7twEEDsR7s56uFAtBVRWnSKWHw80';
  const vectorEmpty = 'v1.e30.w_jcjGBtsx-3rktwk7kz2N_28e90bNYLEBNlWmzMmeQ';

  it('signs session data to the exact bytes existing sessions carry', async () => {
    const key = await deriveSecretKey(vectorSecret, 'session-cookie', 'HMAC');
    await expect(signSessionData({ sessionId: 'opaque-token-1' }, key)).resolves.toBe(
      vectorWithSession,
    );
    await expect(signSessionData({}, key)).resolves.toBe(vectorEmpty);
    await expect(readSessionCookie(vectorWithSession, key)).resolves.toEqual({
      sessionId: 'opaque-token-1',
    });
  });

  effectIt.effect(
    'writes the same cookie value with the same attributes through the Session service',
    () =>
      Effect.gen(function* () {
        const session = yield* Session;
        const jar = yield* CookieJar;

        yield* session.update({ sessionId: 'opaque-token-1' });
        yield* session.clear;

        expect(jar.written).toEqual([
          {
            action: 'set',
            name: '__Host-tarlane_auth',
            value: vectorWithSession,
            options: { httpOnly: true, path: '/', sameSite: 'lax', secure: true, maxAge: 7200 },
          },
          {
            action: 'delete',
            name: '__Host-tarlane_auth',
            value: undefined,
            options: { httpOnly: true, path: '/', sameSite: 'lax', secure: true },
          },
        ]);
      }).pipe(
        Effect.provide(
          sessionLayer({ SESSION_SECRET: vectorSecret, SESSION_ABSOLUTE_LIFETIME_SECONDS: '7200' }),
        ),
      ),
  );

  effectIt.effect('reads a cookie written by the Promise implementation', () =>
    Effect.gen(function* () {
      expect(yield* (yield* Session).data).toEqual({ sessionId: 'opaque-token-1' });
    }).pipe(
      Effect.provide(
        sessionLayer(
          { SESSION_SECRET: vectorSecret },
          { '__Host-tarlane_auth': vectorWithSession },
        ),
      ),
    ),
  );

  effectIt.effect(
    'ignores a cookie signed with another secret, a tampered payload and a missing cookie',
    () =>
      Effect.gen(function* () {
        const otherSecret = yield* Effect.provide(
          Effect.flatMap(Session, (session) => session.data),
          sessionLayer(
            { SESSION_SECRET: 'f'.repeat(32) },
            { '__Host-tarlane_auth': vectorWithSession },
          ),
        );
        const [version, , signature] = vectorWithSession.split('.');
        const forged = btoa('{"sessionId":"someone-else"}').replace(/=+$/, '');
        const tampered = yield* Effect.provide(
          Effect.flatMap(Session, (session) => session.data),
          sessionLayer(
            { SESSION_SECRET: vectorSecret },
            { '__Host-tarlane_auth': `${version}.${forged}.${signature}` },
          ),
        );
        const missing = yield* Effect.provide(
          Effect.flatMap(Session, (session) => session.data),
          sessionLayer({ SESSION_SECRET: vectorSecret }),
        );
        expect([otherSecret, tampered, missing]).toEqual([{}, {}, {}]);
      }),
  );

  it('verifies signatures with the constant-time WebCrypto verify, not a string comparison', async () => {
    const key = await deriveSecretKey(vectorSecret, 'session-cookie', 'HMAC');
    const verify = vi.spyOn(crypto.subtle, 'verify');

    try {
      await readSessionCookie(vectorWithSession, key);
      expect(verify).toHaveBeenCalledTimes(1);
    } finally {
      verify.mockRestore();
    }
  });

  effectIt.effect('fails with the secret length message only when the session is used', () =>
    Effect.gen(function* () {
      const session = yield* Session;
      const messages = yield* Effect.forEach(
        [session.data, session.update({ sessionId: 'a' }), session.clear],
        (effect) =>
          Effect.flip(Effect.sandbox(effect)).pipe(
            Effect.map((cause) => String(Cause.squash(cause))),
          ),
        { concurrency: 1 },
      );
      expect(messages).toEqual(
        Array(3).fill('Error: SESSION_SECRET must be at least 32 characters'),
      );
    }).pipe(Effect.provide(sessionLayer({ SESSION_SECRET: 'too-short' }))),
  );
});

/**
 * Session service over a test cookie jar and a config built from the given variables.
 */
function sessionLayer(env: Partial<Env>, cookies: Record<string, string> = {}) {
  return Session.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(WebConfig.layerFromEnv({ ...testEnv, ...env }), Cookies.layerTest(cookies)),
    ),
  );
}
