import { it as effectIt } from '@effect/vitest';
import { BackgroundWork } from '@tarlane/workers';
import { applyD1Migrations, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { Cause, Context, Effect, Layer, Schema, SchemaIssue } from 'effect';
import {
  HttpRouter,
  HttpServer,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
} from 'effect/http';
import { HttpApiError } from 'effect/http-api';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { Env } from '../env.ts';

import { registryRuntime } from '../runtime/layer.ts';
import { testEnv } from '../test/env.ts';
import { fetchApi } from '../test/fetch-api.ts';
import { publishDocument, seedToken } from '../test/npm-fixtures.ts';
import { edgeFailure, RegistryEdge } from './middleware.ts';
import { respond } from './respond.ts';

const required: Env = { ...testEnv, REGISTRY_REQUIRE_AUTH: 'true' };
const disabled: Env = { ...testEnv, REGISTRY_REQUIRE_AUTH: 'false' };

const OpenApiSummarySchema = Schema.Struct({
  openapi: Schema.String,
  servers: Schema.Array(Schema.Struct({ url: Schema.String })),
  paths: Schema.Record(Schema.String, Schema.Json),
  components: Schema.Struct({
    securitySchemes: Schema.Record(Schema.String, Schema.Json),
  }),
});

function schemaError(kind: HttpApiError.HttpApiSchemaError['kind']) {
  return new HttpApiError.HttpApiSchemaError({
    kind,
    cause: new Schema.SchemaError(new SchemaIssue.InvalidValue(undefined, { message: 'bad' })),
  });
}

/**
 * Passthrough to npmjs on or off, in the shared D1 settings.
 */
async function setPassthrough(enabled: boolean): Promise<void> {
  await testEnv.DB.prepare(
    'UPDATE npm_passthrough_settings SET enabled = ?, min_release_age_seconds = 0 WHERE id = ?',
  )
    .bind(enabled ? 1 : 0, 'default')
    .run();
}

/**
 * Digest of the bytes as an SRI string.
 */
async function integrityOf(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-512', bytes));
  return `sha512-${btoa(String.fromCharCode(...digest))}`;
}

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/**
 * Sends a request through the HttpApi edge with an execution context that counts the work handed to
 * `waitUntil`, and waits for that work.
 */
async function send(runEnv: Env, path: string, init: RequestInit = {}, withContext = true) {
  const real = createExecutionContext();
  let waitUntilCalls = 0;
  const originalWaitUntil = real.waitUntil.bind(real);
  const spy = vi.spyOn(real, 'waitUntil').mockImplementation((promise: Promise<unknown>) => {
    waitUntilCalls += 1;
    originalWaitUntil(promise);
  });
  try {
    const response = await fetchApi(
      runEnv,
      new Request(`http://localhost${path}`, init),
      withContext ? real : undefined,
    );
    await waitOnExecutionContext(real);
    return { response, waitUntilCalls };
  } finally {
    spy.mockRestore();
  }
}

describe('the HttpApi web handler', () => {
  it('answers ping without touching storage', async () => {
    const { response } = await send(disabled, '/-/ping');
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ ok: true });
  });

  it('answers whoami for a token and refuses an anonymous caller', async () => {
    const secret = await seedToken('web-handler-whoami');
    const ok = await send(required, '/-/whoami', {
      headers: { Authorization: `Bearer ${secret}` },
    });
    expect(ok.response.status).toBe(200);
    await expect(ok.response.json()).resolves.toEqual({ username: 'web-handler-whoami' });

    const anonymous = await send(required, '/-/whoami');
    expect(anonymous.response.status).toBe(401);
    expect(anonymous.response.headers.get('Cache-Control')).toBe('no-store');
    await expect(anonymous.response.json()).resolves.toMatchObject({
      error: 'authentication required',
      type: 'unauthorized',
      statusCode: 401,
      code: 'E_AUTH_REQUIRED',
    });
  });

  it('answers an unknown path with the registry 404 envelope, after the auth gate', async () => {
    const unknown = await send(disabled, '/-/nope/x/y/z');
    expect(unknown.response.status).toBe(404);
    await expect(unknown.response.json()).resolves.toEqual({
      error: 'route not found',
      reason: 'route not found',
      type: 'not_found',
      statusCode: 404,
      code: 'E_ROUTE_NOT_FOUND',
    });

    const gated = await send(required, '/-/nope/x/y/z');
    expect(gated.response.status).toBe(401);
  });

  it('gates every route but the two OIDC exchanges when auth is required', async () => {
    const gatedPaths = [
      '/-/ping',
      '/-/openapi.json',
      '/-/docs',
      '/pkg',
      '/pkg/-/pkg-1.0.0.tgz',
      '/anything',
    ];
    const results = await Promise.all(
      gatedPaths.map(async (path) => ({
        path,
        status: (await send(required, path)).response.status,
      })),
    );
    expect(results).toEqual(gatedPaths.map((path) => ({ path, status: 401 })));

    const exchange = await send(required, '/-/npm/v1/oidc/token/exchange/package/pkg', {
      method: 'POST',
    });
    expect(exchange.response.status).toBe(401);
    await expect(exchange.response.json()).resolves.toEqual({
      message: 'OIDC token exchange error - unauthorized',
    });
    const install = await send(required, '/-/tarlane/v1/oidc/token/exchange/install', {
      method: 'POST',
    });
    await expect(install.response.json()).resolves.toEqual({
      message: 'OIDC token exchange error - unauthorized',
    });
  });

  it('serves the OpenAPI document with the public URL and the docs page without bundling the viewer', async () => {
    const document = await send(disabled, '/-/openapi.json');
    expect(document.response.status).toBe(200);
    expect(document.response.headers.get('Content-Type')).toBe('application/json');
    const body = Schema.decodeUnknownSync(OpenApiSummarySchema)(await document.response.json());
    expect(body.openapi).toBe('3.1.0');
    expect(body.servers).toEqual([{ url: testEnv.NPM_REGISTRY_PUBLIC_URL }]);
    expect(Object.keys(body.paths)).toEqual(
      expect.arrayContaining(['/-/ping', '/{escapedPackageName}']),
    );
    expect(body.paths['/-/docs']).toBeUndefined();
    expect(body.components.securitySchemes).toHaveProperty('bearerAuth');

    const docs = await send(disabled, '/-/docs');
    expect(docs.response.status).toBe(200);
    expect(docs.response.headers.get('Content-Type')).toContain('text/html');
    const html = await docs.response.text();
    expect(html).toContain('/-/openapi.json');
    expect(html.length).toBeLessThan(2000);
  });

  it('serves the docs page and the OpenAPI document to every request, not only the first', async () => {
    // A web `Response` body can be read once, so a response built when the
    // router starts would fail from the second request on.
    const rounds = await Promise.all(
      [0, 1, 2].map(async () => {
        const docs = await send(disabled, '/-/docs');
        const docsHtml = await docs.response.text();
        const document = await send(disabled, '/-/openapi.json');
        const documentJson = await document.response.json();
        const ping = await send(disabled, '/-/ping');
        const pingJson = await ping.response.json();
        return {
          docsStatus: docs.response.status,
          docsHtml,
          documentStatus: document.response.status,
          documentJson,
          pingJson,
        };
      }),
    );
    for (const round of rounds) {
      expect(round.docsStatus).toBe(200);
      expect(round.docsHtml).toContain('/-/openapi.json');
      expect(round.documentStatus).toBe(200);
      expect(round.documentJson).toMatchObject({ openapi: '3.1.0' });
      expect(round.pingJson).toEqual({ ok: true });
    }
  });

  it('answers the generic 500 when the env runtime cannot be built, and logs why without the token', async () => {
    const logged: Array<string> = [];
    for (const method of ['log', 'error', 'warn', 'info'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: Array<unknown>) => {
        logged.push(
          args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '),
        );
      });
    }

    // Reading a binding throws, so the registry layer cannot be built from this env.
    const broken: Env = {
      ...testEnv,
      REGISTRY_REQUIRE_AUTH: 'false',
      get DB(): D1Database {
        throw new Error('binding exploded');
      },
    };
    const { response } = await send(broken, '/-/whoami', {
      headers: { Authorization: 'Bearer fnt_SECRETBEARER' },
    });
    expect(response.status).toBe(500);
    expect(response.headers.get('Content-Type')).toContain('application/json');
    await expect(response.json()).resolves.toMatchObject({
      error: 'unexpected server error',
      code: 'E_INTERNAL',
    });
    expect(logged.join('\n')).toContain('registry.request.failed');
    expect(logged.join('\n')).toContain('binding exploded');
    const { response: head } = await send(broken, '/-/whoami', { method: 'HEAD' });
    expect(head.status).toBe(500);
    expect(head.headers.get('Content-Type')).toBe(response.headers.get('Content-Type'));
    expect(head.body).toBeNull();
    expect(logged.join('\n')).not.toContain('fnt_SECRETBEARER');
  });

  it('delivers hooks after a successful write, only with an execution context', async () => {
    const secret = await seedToken('web-handler-hooks');
    const headers = { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' };
    // Warm up the token so its first-use bookkeeping is not counted below.
    await send(required, '/-/whoami', { headers });

    const name = `web-handler-hooks-${crypto.randomUUID()}`;
    const write = (version: string) => ({
      method: 'PUT',
      headers,
      body: JSON.stringify(publishDocument(name, version)),
    });
    const published = await send(required, `/${name}`, write('1.0.0'));
    expect(published.response.status).toBe(200);
    expect(published.waitUntilCalls).toBe(1);

    const conflict = await send(required, `/${name}`, write('1.0.0'));
    expect(conflict.response.status).toBe(409);
    expect(conflict.waitUntilCalls).toBe(0);

    const read = await send(required, `/${name}`, { headers });
    expect(read.waitUntilCalls).toBe(0);

    const noContext = await send(required, `/${name}`, write('1.1.0'), false);
    expect(noContext.response.status).toBe(200);
  });

  it('never writes bearer tokens, cookies or one-time passwords to the logs', async () => {
    const logged: Array<string> = [];
    for (const method of ['log', 'error', 'warn', 'info'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: Array<unknown>) => {
        logged.push(
          args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '),
        );
      });
    }

    const secrets = ['fnt_SECRETBEARER0123456789abcdef', 'session=SECRETCOOKIE', 'SECRETOTP123456'];
    const headers = {
      Authorization: `Bearer ${secrets[0]}`,
      Cookie: secrets[1]!,
      'npm-otp': secrets[2]!,
    };
    // A refused caller, an unknown route, a bad path, a rejected body and a database failure.
    await send(required, '/-/whoami', { headers });
    await send(disabled, '/-/nope', { headers });
    await send(disabled, '/pkg%zz;x', { headers });
    await send(disabled, '/pkg', {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: '{',
    });
    vi.spyOn(testEnv.DB, 'prepare').mockImplementation(() => {
      throw new Error('d1 is down');
    });
    const broken = await send(required, '/pkg', { headers });
    expect(broken.response.status).toBe(500);
    await expect(broken.response.json()).resolves.toMatchObject({ code: 'E_INTERNAL' });

    expect(logged.length).toBeGreaterThan(0);
    for (const secret of secrets) {
      expect(logged.filter((line) => line.includes(secret.replace('session=', '')))).toEqual([]);
    }
  });
});

describe('edge failures', () => {
  effectIt.effect.each(['Params', 'Query', 'Headers', 'Payload'] as const)(
    'answers a rejected %s with the 400 envelope',
    (kind) =>
      Effect.gen(function* () {
        const response = yield* edgeFailure(Cause.die(schemaError(kind)));
        expect(response.status).toBe(400);
        expect(response.headers['content-type']).toContain('application/json');
        const raw = HttpServerResponse.toWeb(response);
        expect(raw.status).toBe(400);
        const body = yield* Effect.promise(() => raw.json());
        expect(body).toEqual({
          error: 'invalid request',
          reason: 'invalid request',
          type: 'bad_request',
          statusCode: 400,
          code: 'E_BAD_REQUEST',
        });
      }),
  );

  effectIt.effect.each(['Body', 'ResponseHeaders'] as const)(
    'answers a response-side %s failure with a 500',
    (kind) =>
      Effect.gen(function* () {
        const response = yield* edgeFailure(Cause.die(schemaError(kind)));
        const raw = HttpServerResponse.toWeb(response);
        expect(raw.status).toBe(500);
        const body = yield* Effect.promise(() => raw.json());
        expect(body).toMatchObject({ code: 'E_INTERNAL' });
      }),
  );

  effectIt.effect(
    'answers an unmatched route with the 404 envelope and any other framework failure with a 500',
    () =>
      Effect.gen(function* () {
        const request = HttpServerRequest.fromWeb(new Request('http://localhost/x'));
        const notFound = new HttpServerError.HttpServerError({
          reason: new HttpServerError.RouteNotFound({ request }),
        });
        const missing = HttpServerResponse.toWeb(yield* edgeFailure(Cause.fail(notFound)));
        expect(missing.status).toBe(404);

        const internal = new HttpServerError.HttpServerError({
          reason: new HttpServerError.InternalError({
            request,
            cause: new Error('Bearer fnt_leak'),
          }),
        });
        const logged: Array<string> = [];
        vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
          logged.push(String(line));
        });
        vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
          logged.push(String(line));
        });
        const failed = HttpServerResponse.toWeb(yield* edgeFailure(Cause.fail(internal)));
        expect(failed.status).toBe(500);
        expect(logged.join('\n')).not.toContain('fnt_leak');
      }),
  );

  effectIt.effect('answers an unexpected defect with the generic 500', () =>
    Effect.gen(function* () {
      const response = HttpServerResponse.toWeb(yield* edgeFailure(Cause.die(new Error('boom'))));
      expect(response.status).toBe(500);
      const body = yield* Effect.promise(() => response.json());
      expect(body).toMatchObject({
        error: 'unexpected server error',
        code: 'E_INTERNAL',
      });
    }),
  );
});

describe('streamed tarballs through the edge', () => {
  it('serves the client in full when the cache fill fails, and leaves no temporary object behind', async () => {
    await setPassthrough(true);
    try {
      const name = `web-handler-fill-${crypto.randomUUID()}`;
      const bytes = new Uint8Array(60_000).map((_, index) => (index * 13) % 256);
      const integrity = await integrityOf(bytes);
      vi.stubGlobal(
        'fetch',
        vi.fn<typeof fetch>(async (input, init) => {
          const url = new URL(new Request(input, init).url);
          return url.pathname.endsWith('.tgz')
            ? new Response(bytes, {
                status: 200,
                headers: { 'Content-Length': String(bytes.byteLength) },
              })
            : Response.json({ version: '1.0.0', dist: { integrity } });
        }),
      );
      vi.spyOn(testEnv.BUCKET, 'put').mockRejectedValue(new Error('r2 is down'));

      const started = Date.now();
      const { response } = await send(
        disabled,
        `/${name}/-/${name}-1.0.0.tgz?npm_upstream=npmjs&npm_version=1.0.0`,
      );
      expect(response.status).toBe(200);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
      // The background fill failed fast instead of waiting on a body nobody reads.
      expect(Date.now() - started).toBeLessThan(3000);
      const leftovers = await testEnv.BUCKET.list({ prefix: '' });
      expect(leftovers.objects.filter((object) => object.key.includes(name))).toEqual([]);
    } finally {
      await setPassthrough(false);
    }
  });
});

describe('request fibers', () => {
  it('preserves a client abort through the registry middleware and response adapter', async () => {
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const route = respond(Effect.sync(() => started.resolve()).pipe(Effect.andThen(Effect.never)));
    const routes = HttpRouter.add('GET', '/pending', route).pipe(
      Layer.provide(RegistryEdge),
      Layer.provide(HttpServer.layerServices),
    );
    const web = HttpRouter.toWebHandler(routes, { disableLogger: true });
    try {
      const services = await registryRuntime(disabled).context();
      const pending = web.handler(
        new Request('http://localhost/pending', { signal: controller.signal }),
        Context.add(services, BackgroundWork, BackgroundWork.fromExecutionContext(undefined)),
      );
      await started.promise;
      controller.abort();
      expect((await pending).status).toBe(499);
    } finally {
      await web.dispose();
    }
  });

  it('lets a failed branch cancel its sibling inside a route handler', async () => {
    // The edge runs handlers through HttpRouter, which makes the route's effect
    // interruptible even though the request fiber starts uninterruptible. A
    // handler that races a failing branch against a long one must not wait for it.
    let siblingInterrupted = false;
    let markInterrupted: (() => void) | undefined;
    const interrupted = new Promise<void>((resolve) => {
      markInterrupted = resolve;
    });
    const routes = HttpRouter.add(
      'GET',
      '/race',
      Effect.gen(function* () {
        yield* Effect.all(
          [
            Effect.sleep(10).pipe(Effect.andThen(Effect.fail('boom'))),
            Effect.never.pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  siblingInterrupted = true;
                  markInterrupted?.();
                }),
              ),
            ),
          ],
          { concurrency: 2 },
        ).pipe(Effect.ignore);
        return HttpServerResponse.text('done');
      }),
    ).pipe(
      // A global middleware wraps the router the way RegistryEdge does.
      Layer.provide(
        HttpRouter.middleware((effect) => effect.pipe(Effect.map((response) => response)), {
          global: true,
        }),
      ),
      Layer.provide(HttpServer.layerServices),
    );
    const web = HttpRouter.toWebHandler(routes, { disableLogger: true });
    const response = await web.handler(new Request('http://localhost/race'));
    expect(await response.text()).toBe('done');
    await interrupted;
    expect(siblingInterrupted).toBe(true);
    await web.dispose();
  });
});
