import { beforeAll, describe, expect, it } from '@effect/vitest';
import { BodyTooLarge, BodyUnreadable } from '@tarlane/workers';
import { Effect } from 'effect';

import { createApp } from '../app.ts';
import {
  applyDockerTestMigrations,
  dockerBearerHeader,
  seedDockerCredential,
  testEnv,
} from '../test/docker-auth.ts';
import { readRequestBody } from './body.ts';

/**
 * Builds a POST request, optionally with a streamed body (which Node needs `duplex` for).
 */
function post(body: BodyInit, headers: Record<string, string> = {}): Request {
  const init: RequestInit = { method: 'POST', headers, body };
  if (body instanceof ReadableStream) {
    const streamedInit: RequestInit & { duplex: 'half' } = { ...init, duplex: 'half' };
    return new Request('http://localhost/body', streamedInit);
  }

  return new Request('http://localhost/body', init);
}

describe('readRequestBody', () => {
  it.effect('reads a body under the cap', () =>
    Effect.gen(function* () {
      const bytes = yield* readRequestBody(post('hello'), 16);
      expect(new TextDecoder().decode(bytes)).toBe('hello');
    }),
  );

  it.effect('reads an empty request as no bytes', () =>
    Effect.gen(function* () {
      const bytes = yield* readRequestBody(new Request('http://localhost/body'), 16);
      expect(bytes.byteLength).toBe(0);
    }),
  );

  it.effect('fails with BodyTooLarge for a declared length over the cap and cancels the body', () =>
    Effect.gen(function* () {
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(4));
        },
        cancel() {
          cancelled = true;
        },
      });
      const failure = yield* Effect.flip(
        readRequestBody(post(body, { 'Content-Length': '1000' }), 16),
      );
      expect(failure).toBeInstanceOf(BodyTooLarge);
      expect(failure).toMatchObject({ maxBytes: 16 });
      expect(cancelled).toBe(true);
    }),
  );

  it.effect('fails with BodyTooLarge as soon as a streamed body crosses the cap', () =>
    Effect.gen(function* () {
      let pulls = 0;
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1;
          controller.enqueue(new Uint8Array(10));
        },
        cancel() {
          cancelled = true;
        },
      });
      const failure = yield* Effect.flip(readRequestBody(post(body), 25));
      expect(failure).toBeInstanceOf(BodyTooLarge);
      expect(cancelled).toBe(true);
      expect(pulls).toBeLessThan(10);
    }),
  );

  it.effect('fails with BodyUnreadable when the body stream errors', () =>
    Effect.gen(function* () {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error('client disconnected'));
        },
      });
      const failure = yield* Effect.flip(readRequestBody(post(body), 16));
      expect(failure).toBeInstanceOf(BodyUnreadable);
    }),
  );

  it.effect('fails with BodyUnreadable, not a defect, when the body was already consumed', () =>
    Effect.gen(function* () {
      const request = post('already read');
      yield* Effect.promise(() => request.arrayBuffer());

      const failure = yield* Effect.flip(readRequestBody(request, 16));
      expect(failure).toBeInstanceOf(BodyUnreadable);
    }),
  );

  it.effect('fails with BodyUnreadable when the body is locked by another reader', () =>
    Effect.gen(function* () {
      const request = post('locked');
      request.body?.getReader();

      const failure = yield* Effect.flip(readRequestBody(request, 16));
      expect(failure).toBeInstanceOf(BodyUnreadable);
    }),
  );
});

describe('consumed request bodies at the routes', () => {
  beforeAll(applyDockerTestMigrations);

  it.effect('answers the token form with the OAuth2 unreadable error, not a 500', () =>
    Effect.gen(function* () {
      const request = new Request('http://localhost/v2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'password', username: 'u', password: 'p' }),
      });
      yield* Effect.promise(() => request.arrayBuffer());

      const response = yield* Effect.promise(() => createApp().fetch(request, testEnv));
      expect(response.status).toBe(400);
      const body = yield* Effect.promise(() => response.json());
      expect(body).toEqual({
        error: 'invalid_request',
        error_description: 'request body could not be read',
      });
    }),
  );

  it.effect('answers a manifest push with MANIFEST_INVALID, not a 500', () =>
    Effect.gen(function* () {
      const credential = yield* Effect.promise(() =>
        seedDockerCredential('consumed-body-pusher', {
          scopes: [
            { action: 'pull', target: 'team/consumed' },
            { action: 'push', target: 'team/consumed' },
          ],
        }),
      );
      const headers = yield* Effect.promise(() =>
        dockerBearerHeader(credential, ['repository:team/consumed:pull,push']),
      );
      const request = new Request('http://localhost/v2/team/consumed/manifests/latest', {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/vnd.oci.image.manifest.v1+json' },
        body: '{}',
      });
      yield* Effect.promise(() => request.arrayBuffer());

      const response = yield* Effect.promise(() => createApp().fetch(request, testEnv));
      expect(response.status).toBe(400);
      const body = yield* Effect.promise(() => response.json());
      expect(body).toMatchObject({
        errors: [{ code: 'MANIFEST_INVALID', message: 'manifest body could not be read' }],
      });
    }),
  );
});
