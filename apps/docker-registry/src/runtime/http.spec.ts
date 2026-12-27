import { testLogger } from '@tarlane/logger/testing';
import { BackgroundWork, runInBackground } from '@tarlane/workers';
import { createExecutionContext } from 'cloudflare:test';
import { Effect, Schema } from 'effect';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { Env } from '../env.ts';
import type { DockerRoute } from './http.ts';

import { createApp } from '../app.ts';
import {
  applyDockerTestMigrations,
  dockerBearerHeader,
  seedDockerCredential,
  testEnv,
} from '../test/docker-auth.ts';
import { DockerRegistryError } from './errors.ts';

/**
 * A failure that is not a registry error, as a route might raise.
 */
class RouteFailure extends Schema.TaggedError<RouteFailure>()('RouteFailure', {
  message: Schema.String,
}) {}

/**
 * Worker bindings for the edge specs, with auth required as in production.
 */
function edgeEnv(): Env {
  return {
    ...testEnv,
    DOCKER_REQUIRE_AUTH: 'true',
    DOCKER_REGISTRY_PUBLIC_URL: 'https://docker.example.test',
    DOCKER_REGISTRY_SERVICE: 'docker.example.test',
  };
}

/**
 * Structured log entry shape verified in HTTP edge tests.
 */
const LogLineSchema = Schema.Struct({
  level: Schema.String,
  service: Schema.String,
  message: Schema.String,
  annotations: Schema.JsonObject,
  error: Schema.optional(Schema.JsonObject),
});

/**
 * Decodes one JSON log line emitted by the structured logger.
 */
const parseLogLine = Schema.decodeUnknownSync(Schema.fromJsonString(LogLineSchema));

/**
 * Decoded structured log entry.
 */
type LogLine = Schema.Schema.Type<typeof LogLineSchema>;

/**
 * An extra route that claims one exact path and answers with the given effect.
 */
function routeAt(
  path: string,
  handler: Effect.Effect<Response | null, Error, BackgroundWork>,
  claimed?: () => void,
): DockerRoute {
  return (_method, requestPath) => {
    if (requestPath !== path) {
      return null;
    }

    claimed?.();
    return handler;
  };
}

/**
 * Reads the JSON log lines a spy recorded.
 */
function loggedLines(spy: { mock: { calls: Array<Array<unknown>> } }): Array<LogLine> {
  return spy.mock.calls.map(([line]) => parseLogLine(String(line)));
}

/**
 * An app whose log lines are captured, with an extra route that records being reached.
 */
function capturedApp() {
  const { layer, records } = testLogger('@tarlane/docker-registry');
  let reached = 0;
  const app = createApp({
    loggerLayer: layer,
    routes: [
      routeAt(
        '/v2/team/app/extra',
        Effect.succeed(new Response('handler ran')),
        () => (reached += 1),
      ),
    ],
  });
  return { app, records, reached: () => reached };
}

/**
 * Builds a minimal Worker ExecutionContext that records `waitUntil` promises.
 */
function testExecutionContext(background: Array<Promise<unknown>>): ExecutionContext {
  const base = createExecutionContext();
  return {
    waitUntil: (promise: Promise<unknown>) => {
      background.push(promise);
    },
    passThroughOnException: () => undefined,
    exports: base.exports,
    props: base.props,
    tracing: base.tracing,
    mapVirtualHost: (fetcher, port) => base.mapVirtualHost(fetcher, port),
    abort: (reason?: unknown) => base.abort(reason),
  };
}

describe('route table', () => {
  it('tries the built-in routes before the extra ones', async () => {
    const claimed = vi.fn<() => void>();
    const app = createApp({
      routes: [routeAt('/v2/', Effect.succeed(new Response('extra', { status: 418 })), claimed)],
    });
    const response = await app.request('/v2/');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({});
    expect(claimed).not.toHaveBeenCalled();
  });

  it('tries extra routes in order and falls through a handler that declines', async () => {
    const declined = vi.fn<() => void>();
    const unreachable = vi.fn<() => void>();
    const app = createApp({
      routes: [
        routeAt('/extra', Effect.succeed(null), declined),
        routeAt('/extra', Effect.succeed(new Response('second', { status: 202 }))),
        routeAt('/extra', Effect.succeed(new Response('third', { status: 203 })), unreachable),
      ],
    });
    const response = await app.request('/extra', undefined, edgeEnv());

    expect(declined).toHaveBeenCalledTimes(1);
    expect(unreachable).not.toHaveBeenCalled();
    expect(response.status).toBe(202);
    await expect(response.text()).resolves.toBe('second');
  });

  it('maps a request nobody handled to the unmatched-route response', async () => {
    const app = createApp({ routes: [routeAt('/extra', Effect.succeed(null))] });
    const declined = await app.request('/extra', undefined, edgeEnv());
    const unknown = await app.request('/elsewhere', undefined, edgeEnv());

    expect(declined.status).toBe(404);
    expect(unknown.status).toBe(404);
    await expect(unknown.json()).resolves.toMatchObject({ errors: [{ code: 'NOT_FOUND' }] });
    expect(unknown.headers.get('Docker-Distribution-Api-Version')).toBe('registry/2.0');
  });
});

describe('request paths', () => {
  beforeAll(applyDockerTestMigrations);

  it.each([
    '/%762/_catalog',
    '/v2/%5Fcatalog',
    '/v2/_catalog;x=1',
    '/v2/a%2Fb/tags/list',
    '/V2/_catalog',
    '/v2//_catalog',
    '/v2/_catalog/',
  ])('never reaches a handler through the spelling %s', async (path) => {
    const credential = await seedDockerCredential('edge-paths', {
      scopes: [{ entity: 'registry', action: 'catalog', target: 'catalog' }],
    });
    const headers = await dockerBearerHeader(credential, ['registry:catalog:*']);
    const response = await createApp().request(path, { headers }, edgeEnv());
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ errors: [{ code: 'NOT_FOUND' }] });
  });

  it('keeps the unsupported-method answer for a path that skips the /v2/ group routes', async () => {
    // The matchers drop empty segments, so `//v2/...` still names a registry
    // resource for the unmatched-route mapping even though no group serves it.
    const response = await createApp().request('//v2/team/api/tags/list', undefined, edgeEnv());
    expect(response.status).toBe(405);
    await expect(response.json()).resolves.toMatchObject({ errors: [{ code: 'UNSUPPORTED' }] });
  });

  it('applies the auth gate before any route under /v2/', async () => {
    const claimed = vi.fn<() => void>();
    const app = createApp({
      routes: [routeAt('/v2/extra', Effect.succeed(new Response('open')), claimed)],
    });
    const response = await app.request('/v2/extra', undefined, edgeEnv());
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toContain(
      'Bearer realm="https://docker.example.test/v2/token"',
    );
    expect(claimed).not.toHaveBeenCalled();
  });

  it('skips the auth gate when the Worker has no bindings', async () => {
    const response = await createApp().request('/v2/team/api/tags/list', { method: 'POST' });
    expect(response.status).toBe(405);
  });
});

it('interrupts a running route when the client disconnects', async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const interrupted = vi.fn<() => void>();
  const handler = Effect.sync(() => started.resolve()).pipe(
    Effect.andThen(Effect.never),
    Effect.onInterrupt(() => Effect.sync(interrupted)),
  );
  const app = createApp({ routes: [routeAt('/extra', handler)] });
  const result = app.request('/extra', { signal: controller.signal }, edgeEnv());
  await started.promise;
  controller.abort();
  expect((await result).status).toBe(499);
  expect(interrupted).toHaveBeenCalledOnce();
});

describe('HEAD requests', () => {
  it('cancels the unused stream and preserves the partial response metadata', async () => {
    const cancel = vi.fn<() => void>();
    const body = new ReadableStream<Uint8Array>({ cancel });
    const partial = new Response(body, {
      status: 206,
      headers: { 'Content-Range': 'bytes 0-4/10', 'Content-Length': '5' },
    });
    const app = createApp({ routes: [routeAt('/extra', Effect.succeed(partial))] });
    const response = await app.request('/extra', { method: 'HEAD' }, edgeEnv());
    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Range')).toBe('bytes 0-4/10');
    expect(response.headers.get('Content-Length')).toBe('5');
    expect(response.body).toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
  });

  beforeAll(applyDockerTestMigrations);

  it('answers HEAD /v2/ without bindings with the headers of GET and no body', async () => {
    const response = await createApp().request('/v2/', { method: 'HEAD' });
    expect(response.status).toBe(200);
    expect(response.headers.get('Docker-Distribution-Api-Version')).toBe('registry/2.0');
    expect(response.headers.get('Content-Type')).toContain('application/json');
    await expect(response.text()).resolves.toBe('');
  });

  it('answers HEAD on a verb route like GET and drops the body', async () => {
    const credential = await seedDockerCredential('edge-head', {
      scopes: [{ entity: 'registry', action: 'catalog', target: 'catalog' }],
    });
    const headers = await dockerBearerHeader(credential, ['registry:catalog:*']);
    const app = createApp();
    const get = await app.request('/v2/_catalog', { headers }, edgeEnv());
    const head = await app.request('/v2/_catalog', { method: 'HEAD', headers }, edgeEnv());
    expect(head.status).toBe(get.status);
    expect(Object.fromEntries(head.headers)).toEqual(Object.fromEntries(get.headers));
    await expect(head.text()).resolves.toBe('');
    await expect(get.json()).resolves.toHaveProperty('repositories');
  });

  it('keeps Content-Length and drops the body of any response to HEAD', async () => {
    const app = createApp({
      routes: [
        routeAt(
          '/extra',
          Effect.succeed(
            new Response('hello', { headers: { 'Content-Length': '5', 'X-Kept': 'yes' } }),
          ),
        ),
      ],
    });
    const response = await app.request('/extra', { method: 'HEAD' }, edgeEnv());
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Length')).toBe('5');
    expect(response.headers.get('X-Kept')).toBe('yes');
    await expect(response.text()).resolves.toBe('');
  });

  it('drops the body of a HEAD error response and keeps its challenge', async () => {
    const response = await createApp().request('/v2/', { method: 'HEAD' }, edgeEnv());
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toContain('Bearer realm=');
    await expect(response.text()).resolves.toBe('');
  });
});

describe('response passthrough', () => {
  it('hands a streamed body through without buffering it', async () => {
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new TextEncoder().encode(`chunk-${pulls};`));
        if (pulls === 3) {
          controller.close();
        }
      },
    });
    const app = createApp({
      routes: [
        routeAt(
          '/extra',
          Effect.succeed(
            new Response(body, {
              status: 206,
              headers: {
                'Content-Range': 'bytes 0-9/100',
                'Content-Type': 'application/octet-stream',
              },
            }),
          ),
        ),
      ],
    });
    const response = await app.request('/extra', undefined, edgeEnv());
    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Range')).toBe('bytes 0-9/100');
    // Only the response headers have been produced; no header was added.
    expect([...response.headers.keys()].toSorted()).toEqual(['content-range', 'content-type']);
    expect(new TextDecoder().decode(await response.arrayBuffer())).toBe('chunk-1;chunk-2;chunk-3;');
  });

  it('keeps a 204 response bodyless and unchanged', async () => {
    const app = createApp({
      routes: [
        routeAt(
          '/extra',
          Effect.succeed(new Response(null, { status: 204, headers: { 'X-Kept': 'yes' } })),
        ),
      ],
    });
    const response = await app.request('/extra', undefined, edgeEnv());
    expect(response.status).toBe(204);
    expect(response.headers.get('X-Kept')).toBe('yes');
    expect([...response.headers.keys()]).toEqual(['x-kept']);
  });
});

describe('failures', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders a DockerRegistryError as its envelope without logging it', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const app = createApp({
      routes: [
        routeAt(
          '/extra',
          Effect.fail(
            DockerRegistryError.create(418, 'TEAPOT', 'short and stout', {
              headers: { 'X-Spout': 'here' },
            }),
          ),
        ),
      ],
    });
    const response = await app.request('/extra', undefined, edgeEnv());
    expect(response.status).toBe(418);
    expect(response.headers.get('X-Spout')).toBe('here');
    await expect(response.json()).resolves.toEqual({
      errors: [{ code: 'TEAPOT', message: 'short and stout' }],
    });
    expect(error).not.toHaveBeenCalled();
  });

  it.each([
    ['a defect', Effect.die(new Error('kaboom'))],
    [
      'a failure that is not a registry error',
      Effect.fail(new RouteFailure({ message: 'kaboom' })),
    ],
  ])(
    'answers %s with UNKNOWN 500 and logs it once with the request context',
    async (_name, failure) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const app = createApp({ routes: [routeAt('/extra', failure)] });
      const response = await app.request(
        '/extra',
        { headers: { 'CF-Connecting-IP': '198.51.100.9', 'User-Agent': 'edge-test' } },
        edgeEnv(),
      );
      expect(response.status).toBe(500);
      expect(response.headers.get('Docker-Distribution-Api-Version')).toBe('registry/2.0');
      await expect(response.json()).resolves.toEqual({
        errors: [{ code: 'UNKNOWN', message: 'internal registry error' }],
      });
      expect(loggedLines(error)).toMatchObject([
        {
          level: 'ERROR',
          service: '@tarlane/docker-registry',
          message: 'docker registry request failed',
          annotations: {
            event: 'docker.registry.request.failed',
            method: 'GET',
            path: '/extra',
            ipAddress: '198.51.100.9',
            userAgent: 'edge-test',
          },
          error: { message: 'kaboom' },
        },
      ]);
    },
  );

  it('answers a matcher that throws without bindings with UNKNOWN 500 through the injected logger', async () => {
    const { layer, records } = testLogger('@tarlane/docker-registry');
    const app = createApp({
      loggerLayer: layer,
      routes: [
        (_method, path) => {
          if (path === '/boom') {
            throw new Error('boom');
          }

          return null;
        },
      ],
    });
    const response = await app.request('/boom');
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({ errors: [{ code: 'UNKNOWN' }] });
    expect(records).toMatchObject([
      {
        annotations: { event: 'docker.registry.request.failed', path: '/boom' },
        error: { message: 'boom' },
      },
    ]);
  });

  it('answers a route that needs services with UNKNOWN 500 when the Worker has no bindings', async () => {
    const { layer, records } = testLogger('@tarlane/docker-registry');
    const app = createApp({
      loggerLayer: layer,
    });
    const response = await app.request('/v2/_catalog');
    const head = await app.request('/v2/_catalog', { method: 'HEAD' });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({ errors: [{ code: 'UNKNOWN' }] });
    expect(head.status).toBe(500);
    await expect(head.text()).resolves.toBe('');
    expect(records).toHaveLength(2);
  });
});

describe('missing Worker bindings', () => {
  it('answers 500 and never reaches a handler or skips auth when env lacks DB', async () => {
    const { app, records, reached } = capturedApp();
    const env = { ...edgeEnv(), DB: undefined };
    const extra = await app.request('/v2/team/app/extra', undefined, env);
    const version = await app.request('/v2/', undefined, env);
    const catalog = await app.request('/v2/_catalog', { method: 'HEAD' }, env);

    expect(extra.status).toBe(500);
    await expect(extra.json()).resolves.toEqual({
      errors: [{ code: 'UNKNOWN', message: 'internal registry error' }],
    });
    // Not even the version check answers 200 or 401: the Worker is misconfigured.
    expect(version.status).toBe(500);
    expect(catalog.status).toBe(500);
    await expect(catalog.text()).resolves.toBe('');
    expect(reached()).toBe(0);
    expect(records.map((record) => record.annotations)).toEqual([
      expect.objectContaining({
        event: 'docker.registry.config.binding_missing',
        missingBindings: ['DB'],
      }),
      expect.objectContaining({
        event: 'docker.registry.config.binding_missing',
        missingBindings: ['DB'],
      }),
      expect.objectContaining({
        event: 'docker.registry.config.binding_missing',
        missingBindings: ['DB'],
      }),
    ]);
  });

  it('answers 500 when env lacks the R2 bucket', async () => {
    const { app, records, reached } = capturedApp();
    const env = { ...edgeEnv(), BUCKET: undefined };
    const response = await app.request('/v2/team/app/extra', undefined, env);
    expect(response.status).toBe(500);
    expect(reached()).toBe(0);
    expect(records.map((record) => record.annotations)).toEqual([
      expect.objectContaining({
        event: 'docker.registry.config.binding_missing',
        missingBindings: ['BUCKET'],
      }),
    ]);
  });
});

describe('background work', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('registers work with waitUntil and answers before it finishes', async () => {
    const background: Array<Promise<unknown>> = [];
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let finished = false;
    const app = createApp({
      routes: [
        routeAt(
          '/extra',
          runInBackground(
            Effect.promise(() => gate).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  finished = true;
                }),
              ),
            ),
          ).pipe(Effect.as(new Response(null, { status: 202 }))),
        ),
      ],
    });
    const response = await app.fetch(
      new Request('http://localhost/extra'),
      edgeEnv(),
      testExecutionContext(background),
    );
    expect(response.status).toBe(202);
    expect(background).toHaveLength(1);
    expect(finished).toBe(false);
    release?.();
    await Promise.all(background);
    expect(finished).toBe(true);
  });

  it('logs a rejected background promise as a warning with the request context', async () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const background: Array<Promise<unknown>> = [];
    const app = createApp({
      routes: [
        routeAt(
          '/extra',
          BackgroundWork.use((work) =>
            Effect.sync(() => {
              work.waitUntil(
                Promise.reject(
                  new Error('late failure dck_0123456789abcdefghijklmnopqrstuvwxyzABCD'),
                ),
              );
              return new Response(null, { status: 202 });
            }),
          ),
        ),
      ],
    });
    const response = await app.fetch(
      new Request('http://localhost/extra', { headers: { 'User-Agent': 'edge-test' } }),
      edgeEnv(),
      testExecutionContext(background),
    );
    await Promise.all(background);

    expect(response.status).toBe(202);
    expect(warn.mock.calls.flat().join()).not.toContain('dck_012345');
    expect(loggedLines(warn)).toMatchObject([
      {
        level: 'WARN',
        service: '@tarlane/docker-registry',
        message: 'background work failed',
        annotations: {
          event: 'background.work.failed',
          method: 'GET',
          path: '/extra',
          userAgent: 'edge-test',
        },
        error: { message: 'late failure <redacted>' },
      },
    ]);
  });

  it('runs background work without an execution context', async () => {
    let ran = false;
    const app = createApp({
      routes: [
        routeAt(
          '/extra',
          runInBackground(
            Effect.sync(() => {
              ran = true;
            }),
          ).pipe(Effect.as(new Response(null, { status: 202 }))),
        ),
      ],
    });
    const response = await app.fetch(new Request('http://localhost/extra'), edgeEnv());
    expect(response.status).toBe(202);
    await vi.waitFor(() => expect(ran).toBe(true));
  });
});

describe('app.request', () => {
  it('accepts a path without a leading slash, an absolute URL and a Request', async () => {
    const app = createApp();
    const bare = await app.request('v2/');
    const absolute = await app.request('http://registry.example.test/v2/');
    const fromRequest = await app.request(new Request('http://localhost/v2/', { method: 'HEAD' }));
    const merged = await app.request(new Request('http://localhost/v2/'), { method: 'HEAD' });

    expect(bare.status).toBe(200);
    expect(absolute.status).toBe(200);
    expect(fromRequest.status).toBe(200);
    await expect(fromRequest.text()).resolves.toBe('');
    expect(merged.status).toBe(200);
    await expect(merged.text()).resolves.toBe('');
  });
});
