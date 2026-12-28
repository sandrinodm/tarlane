import type { DatabaseClient } from '@tarlane/db/d1';
import type * as oauth from 'oauth4webapi';

import { RecordedLogs, runRaw, testEnv, testLayer } from '@/test/runtime.ts';
import { it as effectIt } from '@effect/vitest';
import { Hashing, Ids } from '@tarlane/crypto';
import * as schema from '@tarlane/db';
import { Database, DatabaseError, makeDatabase } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { Effect, Fiber, Layer, Schema } from 'effect';
import { JoseError } from 'effect/jose';
import { TestClock } from 'effect/testing';
import { createHash } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import type { RegistryManagementFixture } from '../../test/test-utils.ts';
import type { Env } from '../env.server.ts';
import type { KeyResolver } from './logout-token.server.ts';
import type { OidcProviderConfig } from './oidc.server.ts';

import { createRegistryManagementFixture } from '../../test/test-utils.ts';
import { WebConfig } from '../runtime/config.server.ts';
import { Cookies, CurrentRequest } from '../runtime/request.server.ts';
import { IdpLogout } from '../services/idp-logout.service.ts';
import { sanitizeErrorCause } from './error-cause.server.ts';
import {
  handleAuth0BackchannelLogout as handleAuth0BackchannelLogoutEffect,
  handleOktaGlobalTokenRevocation as handleOktaGlobalTokenRevocationEffect,
} from './idp-logout.server.ts';
import { LoginError } from './login-error.server.ts';
import {
  BACKCHANNEL_LOGOUT_EVENT,
  GLOBAL_TOKEN_REVOCATION_TYPE,
  Jwks,
  JwksUnavailableError,
  makeKeyResolver,
} from './logout-token.server.ts';
import { OidcDiscovery } from './oidc-discovery.server.ts';
import { Session } from './session.server.ts';

/**
 * JSON-valued test payload dictionary allowing omitted keys via `undefined`.
 */
type JsonBag = Record<string, Schema.Json | undefined>;

/**
 * Decoder for JSON object strings stored in audit log payloads.
 */
const decodeJsonObject = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));

/**
 * Base64url-encodes a JSON value.
 */
function b64u(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

const noop = () => undefined;

/**
 * Creates a deferred promise and its resolve callback.
 */
function createDeferred() {
  let resolve: () => void = noop;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

/**
 * Extracts a string URL from any `fetch` input.
 */
function requestInputUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }

  return 'url' in input ? input.url : input.href;
}

/**
 * Builds a JSON HTTP response for scripted issuer fetch handlers.
 */
function jsonResponse(body: unknown): Promise<Response> {
  return Promise.resolve(
    new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } }),
  );
}

/**
 * Shared mutable test harness state for logout endpoint specs.
 */
type LogoutMocks = {
  db: DatabaseClient | undefined;
  discover: ReturnType<
    typeof vi.fn<
      (
        config: OidcProviderConfig,
        options?: { rememberFailure?: boolean },
      ) => Promise<oauth.AuthorizationServer>
    >
  >;
  env: Partial<Env>;
  failBatch: boolean;
  gates: Array<QueryGate>;
  getCookie: ReturnType<typeof vi.fn<(name: string) => string | undefined>>;
  jwks: KeyResolver | undefined;
  logError: ReturnType<typeof vi.fn<(entry: unknown) => void>>;
  logWarn: ReturnType<typeof vi.fn<(entry: unknown) => void>>;
  useAppSession: ReturnType<typeof vi.fn<() => void>>;
};

const mocks: LogoutMocks = {
  db: undefined,
  discover:
    vi.fn<
      (
        config: OidcProviderConfig,
        options?: { rememberFailure?: boolean },
      ) => Promise<oauth.AuthorizationServer>
    >(),
  env: {},
  failBatch: false,
  gates: [],
  getCookie: vi.fn<(name: string) => string | undefined>(),
  jwks: undefined,
  logError: vi.fn<(entry: unknown) => void>(),
  logWarn: vi.fn<(entry: unknown) => void>(),
  useAppSession: vi.fn<() => void>(),
};

/**
 * Holds the `occurrence`-th call of a database operation (counted across requests from when the
 * gate is registered) until the test releases it, so a test can interleave two requests.
 */
type QueryGate = {
  operation: string;
  occurrence: number;
  seen: number;
  reached: Promise<void>;
  arrive: () => void;
  released: Promise<void>;
  release: () => void;
};

/**
 * Registers a gate for the `occurrence`-th call of `operation`.
 */
function gateQuery(operation: string, occurrence: number): Pick<QueryGate, 'reached' | 'release'> {
  const reached = createDeferred();
  const released = createDeferred();
  const gate: QueryGate = {
    operation,
    occurrence,
    seen: 0,
    reached: reached.promise,
    arrive: reached.resolve,
    released: released.promise,
    release: released.resolve,
  };
  mocks.gates.push(gate);

  return gate;
}

/**
 * The fixture database, with every registered gate applied.
 */
function gatedDatabase(): Database['Service'] {
  if (mocks.db === undefined) {
    throw new Error('test database not initialized');
  }

  const base = makeDatabase(mocks.db, testEnv.DB);
  return Database.of({
    ...base,
    query: (operation, run) =>
      Effect.suspend(() => {
        if (mocks.failBatch && operation === 'authLogoutTokenReplays.applyBatch') {
          return Effect.fail(new DatabaseError({ operation, cause: new Error('d1 unavailable') }));
        }

        const waits: Array<Promise<void>> = [];
        for (const gate of mocks.gates) {
          if (gate.operation === operation && ++gate.seen === gate.occurrence) {
            gate.arrive();
            waits.push(gate.released);
          }
        }

        return waits.length === 0
          ? base.query(operation, run)
          : Effect.forEach(waits, (wait) => Effect.promise(() => wait), {
              // At most a few test synchronization gates are registered per test.
              concurrency: 'unbounded',
            }).pipe(Effect.andThen(base.query(operation, run)));
      }),
  });
}

/**
 * Services the endpoints run against: the fixture database, the environment the test set, scripted
 * discovery and key sets, and cookie and session services that record any use (the endpoints must
 * never touch them).
 */
function layerFor(request: Request) {
  const scripted = Layer.mergeAll(
    Layer.succeed(
      OidcDiscovery,
      OidcDiscovery.of({
        discover: (config, options) =>
          // The scripted discovery rejects with whatever the test chose; the handler maps every
          // failure to a 500.
          Effect.tryPromise({
            try: () => Promise.resolve(mocks.discover(config, options)),
            catch: (error) =>
              new LoginError({
                provider: config.id,
                code: `${config.id}_callback_failed`,
                cause: sanitizeErrorCause(error),
              }),
          }),
        discoverGoogle: Effect.die(new Error('unexpected discoverGoogle call')),
      }),
    ),
    Layer.succeed(
      Jwks,
      Jwks.of({
        resolver: () =>
          Effect.sync(() => {
            if (mocks.jwks === undefined) {
              throw new Error('test jwks not initialized');
            }

            return mocks.jwks;
          }),
      }),
    ),
    Layer.succeed(
      Cookies,
      Cookies.of({
        get: (name) => Effect.sync(() => mocks.getCookie(name)),
        set: (name) => Effect.sync(() => void mocks.getCookie(name)),
        delete: (name) => Effect.sync(() => void mocks.getCookie(name)),
      }),
    ),
    Layer.succeed(
      Session,
      Session.of({
        data: Effect.sync(() => {
          mocks.useAppSession();
          return {};
        }),
        update: () =>
          Effect.sync(() => {
            mocks.useAppSession();
          }),
        clear: Effect.sync(() => {
          mocks.useAppSession();
        }),
      }),
    ),
  );
  const infrastructure = Layer.mergeAll(
    Layer.sync(Database, gatedDatabase),
    Hashing.layer,
    Ids.layer,
  );
  return Layer.mergeAll(
    WebConfig.layerFromEnv({ ...testEnv, ...mocks.env }),
    CurrentRequest.layerFor(request),
    scripted,
    RecordedLogs.layer,
  ).pipe(Layer.provideMerge(IdpLogout.layer.pipe(Layer.provideMerge(infrastructure))));
}

/**
 * Runs an endpoint effect and forwards what it logged to the log mocks, in the shape the handlers
 * log.
 */
async function runEndpoint(
  effect: Effect.Effect<
    Response,
    never,
    WebConfig | CurrentRequest | IdpLogout | OidcDiscovery | Jwks
  >,
  request: Request,
): Promise<Response> {
  return runRaw(
    Effect.gen(function* () {
      const response = yield* effect;
      for (const entry of (yield* RecordedLogs).entries) {
        const { event, ...fields } = entry.annotations;
        const logged =
          entry.error === undefined
            ? { event, fields, msg: entry.message }
            : { event, fields, msg: entry.message, err: entry.error };
        if (entry.level === 'Warn') {
          mocks.logWarn(logged);
        } else if (entry.level === 'Error') {
          mocks.logError(logged);
        }
      }

      return response;
    }),
    layerFor(request),
  );
}

/**
 * Handles an Auth0 back-channel logout request.
 */
function handleAuth0BackchannelLogout(request: Request): Promise<Response> {
  return runEndpoint(handleAuth0BackchannelLogoutEffect(), request);
}

/**
 * Handles an Okta Global Token Revocation request.
 */
function handleOktaGlobalTokenRevocation(request: Request): Promise<Response> {
  return runEndpoint(handleOktaGlobalTokenRevocationEffect(), request);
}

const auth0Issuer = 'https://tenant.auth0.com/';
const oktaIssuer = 'https://example.okta.com';
const endpointUrl = 'https://dashboard.example/api/auth/okta/global-token-revocation';
const auth0Url = 'https://dashboard.example/api/auth/auth0/backchannel-logout';

let signingKey: CryptoKeyPair;
let otherKey: CryptoKeyPair;
let fixture: RegistryManagementFixture;

/**
 * Generates an RSA signing key pair with WebCrypto.
 */
function generateKeyPair(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );
}

/**
 * A key resolver that fails the way the remote key set does when the keys cannot be loaded.
 */
function unavailableKeys(error: JwksUnavailableError): KeyResolver {
  return {
    resolve: () =>
      Effect.fail(
        new JoseError.JoseError({
          reason: new JoseError.KeySetUnavailable({
            description: 'jwks_unavailable',
            cause: error,
          }),
        }),
      ),
  };
}

/**
 * Signs a compact RS256 JWT.
 */
async function sign(
  claims: JsonBag,
  typ: string | undefined,
  key: CryptoKey = signingKey.privateKey,
): Promise<string> {
  const input = `${b64u({ alg: 'RS256', typ, kid: 'key-1' })}.${b64u(claims)}`;
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(input),
  );
  return `${input}.${Buffer.from(signature).toString('base64url')}`;
}

/**
 * Current Unix time in seconds.
 */
function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Signs an Auth0 logout token.
 */
function auth0Token(overrides: JsonBag = {}): Promise<string> {
  return sign(
    {
      iss: auth0Issuer,
      aud: 'auth0-client',
      iat: nowSeconds(),
      exp: nowSeconds() + 120,
      jti: crypto.randomUUID(),
      sub: 'auth0|1',
      sid: 'sid-a',
      events: { [BACKCHANNEL_LOGOUT_EVENT]: {} },
      ...overrides,
    },
    'JWT',
  );
}

/**
 * Posts a logout token to the Auth0 endpoint.
 */
function postAuth0(
  token: string | null,
  init: { contentType?: string; body?: string } = {},
): Promise<Response> {
  return handleAuth0BackchannelLogout(
    new Request(auth0Url, {
      method: 'POST',
      headers: { 'Content-Type': init.contentType ?? 'application/x-www-form-urlencoded' },
      body:
        init.body ??
        (token === null ? '' : new URLSearchParams({ logout_token: token }).toString()),
    }),
  );
}

/**
 * Signs an Okta revocation token.
 */
function oktaToken(overrides: JsonBag = {}): Promise<string> {
  return sign(
    {
      iss: oktaIssuer,
      aud: endpointUrl,
      sub: 'okta-client',
      iat: nowSeconds(),
      nbf: nowSeconds() - 300,
      exp: nowSeconds() + 300,
      jti: crypto.randomUUID(),
      ...overrides,
    },
    GLOBAL_TOKEN_REVOCATION_TYPE,
  );
}

/**
 * Posts a revocation request to the Okta endpoint.
 */
function postOkta(
  token: string | null,
  body: unknown = { sub_id: { format: 'email', email: 'ada@example.com' } },
) {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (token !== null) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  return handleOktaGlobalTokenRevocation(
    new Request(endpointUrl, {
      method: 'POST',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
}

/**
 * Lists the ids of the remaining sessions.
 */
async function sessionIds(): Promise<Array<string>> {
  const rows = await runSql(
    Sql.rows(
      { id: schema.userSessions.fields.id },
      fixture.db`SELECT "user_sessions"."id"
FROM "user_sessions"`,
    ),
  );
  return rows.map((row) => row.id).toSorted();
}

/**
 * Inserts a dashboard session.
 */
function insertSession(
  id: string,
  userId: string,
  fields: {
    loginProvider?: 'google' | 'github' | 'okta' | 'auth0';
    providerSubject?: string;
    providerSessionId?: string;
    createdAt?: number;
  } = {},
) {
  return runSql(
    fixture.db`INSERT INTO "user_sessions" ${fixture.db.insert({
      id,
      userId,
      sessionId: `hash-${id}`,
      createdAt: fields.createdAt ?? nowSeconds() - 100,
      idleExpiresAt: nowSeconds() + 1000,
      absoluteExpiresAt: nowSeconds() + 2000,
      ...fields,
    })}`,
  );
}

/**
 * Reads the audit events written by logout requests.
 */
async function auditEvents() {
  const rows = await runSql(
    Sql.readRows(
      schema.auditLogs,
      fixture.db`SELECT *
FROM "audit_logs"`,
    ),
  );
  const events: Array<(typeof rows)[number] & { payload: Schema.JsonObject }> = [];
  for (const row of rows) {
    events.push({ ...row, payload: decodeJsonObject(row.payloadJson) });
  }

  return events;
}

/**
 * Builds an npm token row for registry credential revocation tests.
 */
function makeRegistryToken(
  id: string,
  ownerUserId: string,
  kind: 'admin' | 'automation' | 'oidc_session',
) {
  return {
    id,
    name: id,
    tokenPrefix: `p-${id}`,
    tokenHash: `h-${id}`,
    tokenMask: `m-${id}`,
    ownerUserId,
    kind,
  };
}

/**
 * Builds a Docker credential row for registry credential revocation tests.
 */
function makeDockerCredential(id: string, ownerUserId: string) {
  return {
    id,
    name: id,
    tokenPrefix: `p-${id}`,
    tokenHash: `h-${id}`,
    tokenMask: `m-${id}`,
    ownerUserId,
    kind: 'automation' as const,
  };
}

/**
 * Seeds npm tokens and Docker credentials, with a bearer session, for two users.
 */
async function seedRegistryCredentials() {
  await runSql(
    fixture.db.batch(
      [
        makeRegistryToken('t-admin', 'u1', 'admin'),
        makeRegistryToken('t-auto', 'u1', 'automation'),
        makeRegistryToken('t-other', 'u2', 'automation'),
        { ...makeRegistryToken('t-revoked', 'u1', 'automation'), revokedAt: 5 },
      ].map((record) => fixture.db`INSERT INTO "npm_tokens" ${fixture.db.insert(record)}`),
    ),
  );
  await runSql(
    fixture.db.batch(
      [makeDockerCredential('c-1', 'u1'), makeDockerCredential('c-2', 'u2')].map(
        (record) => fixture.db`INSERT INTO "docker_credentials" ${fixture.db.insert(record)}`,
      ),
    ),
  );
  await runSql(
    fixture.db.batch(
      [
        {
          id: 'b-1',
          credentialId: 'c-1',
          tokenPrefix: 'bp-1',
          tokenHash: 'bh-1',
          tokenMask: 'bm-1',
          expiresAt: nowSeconds() + 100,
        },
        {
          id: 'b-2',
          credentialId: 'c-2',
          tokenPrefix: 'bp-2',
          tokenHash: 'bh-2',
          tokenMask: 'bm-2',
          expiresAt: nowSeconds() + 100,
        },
      ].map(
        (record) => fixture.db`INSERT INTO "docker_bearer_sessions" ${fixture.db.insert(record)}`,
      ),
    ),
  );
}

/**
 * Reads which npm tokens and Docker credentials are revoked, plus remaining bearer sessions.
 */
async function registryState() {
  const npm = await runSql(
    Sql.readRows(
      schema.tokens,
      fixture.db`SELECT *
FROM "npm_tokens"`,
    ),
  );
  const docker = await runSql(
    Sql.readRows(
      schema.dockerCredentials,
      fixture.db`SELECT *
FROM "docker_credentials"`,
    ),
  );
  const bearers = await runSql(
    Sql.rows(
      { id: schema.dockerBearerSessions.fields.id },
      fixture.db`SELECT "docker_bearer_sessions"."id"
FROM "docker_bearer_sessions"`,
    ),
  );
  return {
    npmRevoked: npm
      .filter((row) => row.revokedAt !== null)
      .map((row) => row.id)
      .toSorted(),
    dockerRevoked: docker
      .filter((row) => row.revokedAt !== null)
      .map((row) => row.id)
      .toSorted(),
    bearers: bearers.map((row) => row.id).toSorted(),
  };
}

beforeAll(async () => {
  signingKey = await generateKeyPair();
  otherKey = await generateKeyPair();
  const jwk = {
    ...(await crypto.subtle.exportKey('jwk', signingKey.publicKey)),
    kid: 'key-1',
    alg: 'RS256',
  };
  mocks.jwks = await runRaw(makeKeyResolver([jwk]), Layer.empty);
});

beforeEach(async () => {
  vi.clearAllMocks();
  fixture = createRegistryManagementFixture();
  mocks.db = fixture.db;
  mocks.failBatch = false;
  mocks.gates = [];
  mocks.env = {
    APP_PUBLIC_URL: 'https://dashboard.example',
    SESSION_SECRET: 'secret',
    AUTH0_ISSUER: 'tenant.auth0.com',
    AUTH0_CLIENT_ID: 'auth0-client',
    AUTH0_CLIENT_SECRET: 'auth0-secret',
    AUTH0_BACKCHANNEL_LOGOUT_ENABLED: 'true',
    OKTA_ISSUER: 'https://example.okta.com/oauth2/aus1',
    OKTA_CLIENT_ID: 'okta-client',
    OKTA_CLIENT_SECRET: 'okta-secret',
    OKTA_UNIVERSAL_LOGOUT_ENABLED: 'true',
  };
  mocks.discover.mockImplementation((config: { issuer: string }) =>
    Promise.resolve({ issuer: config.issuer, jwks_uri: `${new URL(config.issuer).origin}/keys` }),
  );
  await runSql(
    fixture.db.batch(
      [
        { id: 'u1', email: 'ada@example.com', role: 'member' },
        { id: 'u2', email: 'bob@example.com', role: 'member' },
      ].map((record) => fixture.db`INSERT INTO "users" ${fixture.db.insert(record)}`),
    ),
  );
  await runSql(
    fixture.db`INSERT INTO "user_identities" ${fixture.db.insert({
      id: 'idn-1',
      userId: 'u1',
      provider: 'okta',
      providerSubject: '00u1',
      email: 'ada@example.com',
    })}`,
  );
});

afterEach(() => {
  fixture.close();
});

describe('Auth0 back-channel logout endpoint', () => {
  it('answers 404 when the feature flag is off or Auth0 is not configured, before anything else', async () => {
    mocks.env = { ...mocks.env, AUTH0_BACKCHANNEL_LOGOUT_ENABLED: 'false' };
    expect((await postAuth0(await auth0Token())).status).toBe(404);

    mocks.env = { ...mocks.env, AUTH0_BACKCHANNEL_LOGOUT_ENABLED: 'true', AUTH0_CLIENT_ID: '' };
    expect((await postAuth0(await auth0Token())).status).toBe(404);
    expect(mocks.discover).not.toHaveBeenCalled();
  });

  it.each(['GET', 'PUT', 'DELETE', 'PATCH'])(
    'answers 405 with Allow: POST for %s',
    async (method) => {
      const response = await handleAuth0BackchannelLogout(new Request(auth0Url, { method }));
      expect(response.status).toBe(405);
      expect(response.headers.get('Allow')).toBe('POST');
    },
  );

  it('ends only the sessions of the logged out provider session and keeps other sessions', async () => {
    await insertSession('s1', 'u1', {
      loginProvider: 'auth0',
      providerSubject: 'auth0|1',
      providerSessionId: 'sid-a',
    });
    // The same provider session shared by another dashboard session of the same user.
    await insertSession('s2', 'u1', {
      loginProvider: 'auth0',
      providerSubject: 'auth0|1',
      providerSessionId: 'sid-a',
    });
    await insertSession('s3', 'u1', {
      loginProvider: 'auth0',
      providerSubject: 'auth0|1',
      providerSessionId: 'sid-b',
    });
    await insertSession('s4', 'u1', {
      loginProvider: 'google',
      providerSubject: 'auth0|1',
      providerSessionId: 'sid-a',
    });
    await insertSession('s5', 'u2', {
      loginProvider: 'auth0',
      providerSubject: 'auth0|2',
      providerSessionId: 'sid-a',
    });
    await insertSession('s6', 'u1');

    const response = await postAuth0(await auth0Token());
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await sessionIds()).toEqual(['s3', 's4', 's5', 's6']);
    expect(mocks.logWarn).not.toHaveBeenCalled();
  });

  it('matches the subject too when both sid and sub are present', async () => {
    await insertSession('s1', 'u1', {
      loginProvider: 'auth0',
      providerSubject: 'auth0|9',
      providerSessionId: 'sid-a',
    });

    expect((await postAuth0(await auth0Token())).status).toBe(200);
    expect(await sessionIds()).toEqual(['s1']);
  });

  it('also ends sessions without a stored provider session id when the subject matches', async () => {
    await insertSession('legacy', 'u1', { loginProvider: 'auth0', providerSubject: 'auth0|1' });
    await insertSession('other-sub', 'u1', { loginProvider: 'auth0', providerSubject: 'auth0|2' });
    await insertSession('other-sid', 'u1', {
      loginProvider: 'auth0',
      providerSubject: 'auth0|1',
      providerSessionId: 'sid-b',
    });
    await insertSession('google', 'u1', { loginProvider: 'google', providerSubject: 'auth0|1' });
    await insertSession('late', 'u1', {
      loginProvider: 'auth0',
      providerSubject: 'auth0|1',
      createdAt: nowSeconds() + 500,
    });

    expect((await postAuth0(await auth0Token())).status).toBe(200);

    expect(await sessionIds()).toEqual(['google', 'late', 'other-sid', 'other-sub']);
  });

  it('accepts a token without a typ header', async () => {
    await insertSession('s1', 'u1', {
      loginProvider: 'auth0',
      providerSubject: 'auth0|1',
      providerSessionId: 'sid-a',
    });
    const token = await sign(
      {
        iss: auth0Issuer,
        aud: 'auth0-client',
        iat: nowSeconds(),
        exp: nowSeconds() + 120,
        jti: crypto.randomUUID(),
        sub: 'auth0|1',
        sid: 'sid-a',
        events: { [BACKCHANNEL_LOGOUT_EVENT]: {} },
      },
      undefined,
    );
    expect((await postAuth0(token)).status).toBe(200);
    expect(await sessionIds()).toEqual([]);
  });

  it('ends every session of the subject when the token has only a sub', async () => {
    await insertSession('s1', 'u1', {
      loginProvider: 'auth0',
      providerSubject: 'auth0|1',
      providerSessionId: 'sid-a',
    });
    await insertSession('s2', 'u1', {
      loginProvider: 'auth0',
      providerSubject: 'auth0|1',
      providerSessionId: 'sid-b',
    });
    await insertSession('s3', 'u1', {
      loginProvider: 'auth0',
      providerSubject: 'auth0|2',
      providerSessionId: 'sid-c',
    });

    expect((await postAuth0(await auth0Token({ sid: undefined }))).status).toBe(200);
    expect(await sessionIds()).toEqual(['s3']);
  });

  it('keeps sessions created after the token was issued', async () => {
    const iat = nowSeconds();
    await insertSession('old', 'u1', {
      loginProvider: 'auth0',
      providerSubject: 'auth0|1',
      providerSessionId: 'sid-a',
      createdAt: iat - 5,
    });
    await insertSession('edge', 'u1', {
      loginProvider: 'auth0',
      providerSubject: 'auth0|1',
      providerSessionId: 'sid-a',
      createdAt: iat + 60,
    });
    await insertSession('new', 'u1', {
      loginProvider: 'auth0',
      providerSubject: 'auth0|1',
      providerSessionId: 'sid-a',
      createdAt: iat + 61,
    });

    expect((await postAuth0(await auth0Token({ iat }))).status).toBe(200);
    expect(await sessionIds()).toEqual(['new']);
  });

  it('ends the session for a token with fractional timestamps and still detects its replay', async () => {
    const exp = nowSeconds() + 120;
    const token = await auth0Token({ iat: nowSeconds() - 0.5, exp: exp + 0.5 });
    await insertSession('s1', 'u1', {
      loginProvider: 'auth0',
      providerSubject: 'auth0|1',
      providerSessionId: 'sid-a',
    });

    expect((await postAuth0(token)).status).toBe(200);
    expect(await sessionIds()).toEqual([]);
    const [replay] = await runSql(
      Sql.readRows(
        schema.authLogoutTokenReplays,
        fixture.db`SELECT *
FROM "auth_logout_token_replays"`,
      ),
    );
    // Rounded up, so the record outlives the token.
    expect(replay?.expiresAt).toBe(exp + 61);

    expect((await postAuth0(token)).status).toBe(200);
    expect(await auditEvents()).toHaveLength(1);
  });

  it('answers 200 and changes nothing for an unknown session', async () => {
    await insertSession('s1', 'u1', {
      loginProvider: 'auth0',
      providerSubject: 'auth0|1',
      providerSessionId: 'sid-z',
    });

    expect(
      (await postAuth0(await auth0Token({ sid: 'unknown', sub: 'auth0|unknown' }))).status,
    ).toBe(200);
    expect(await sessionIds()).toEqual(['s1']);
  });

  it('audits the logout as a system event without storing identifiers', async () => {
    await insertSession('s1', 'u1', {
      loginProvider: 'auth0',
      providerSubject: 'auth0|1',
      providerSessionId: 'sid-a',
    });

    await postAuth0(await auth0Token());

    const [event] = await auditEvents();
    expect(event).toMatchObject({
      eventType: 'auth.logout.backchannel',
      actorType: 'system',
      actorLabel: 'auth0',
      payload: { provider: 'auth0', sessionsRevoked: 1, sidPresent: true },
    });
    expect(JSON.stringify(event?.payload)).not.toContain('sid-a');
  });

  it('treats a replayed token as processed without a second audit event or deletion', async () => {
    const token = await auth0Token();
    await insertSession('s1', 'u1', {
      loginProvider: 'auth0',
      providerSubject: 'auth0|1',
      providerSessionId: 'sid-a',
    });
    expect((await postAuth0(token)).status).toBe(200);
    await insertSession('s2', 'u1', {
      loginProvider: 'auth0',
      providerSubject: 'auth0|1',
      providerSessionId: 'sid-a',
    });

    expect((await postAuth0(token)).status).toBe(200);

    expect(await sessionIds()).toEqual(['s2']);
    expect(await auditEvents()).toHaveLength(1);
    const replays = await runSql(
      Sql.readRows(
        schema.authLogoutTokenReplays,
        fixture.db`SELECT *
FROM "auth_logout_token_replays"`,
      ),
    );
    expect(replays).toHaveLength(1);
    expect(replays[0]?.jtiHash).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('stores the SHA-256 of "logout-jti:<jti>" as lowercase hex, the same value earlier deployments stored', async () => {
    await postAuth0(await auth0Token({ jti: 'fixed-jti-1' }));

    const [replay] = await runSql(
      Sql.readRows(
        schema.authLogoutTokenReplays,
        fixture.db`SELECT *
FROM "auth_logout_token_replays"`,
      ),
    );
    expect(replay?.jtiHash).toBe(
      createHash('sha256').update('logout-jti:fixed-jti-1').digest('hex'),
    );
    expect(replay).toMatchObject({ provider: 'auth0', issuer: auth0Issuer });
  });

  it('prunes expired replay records', async () => {
    await runSql(
      fixture.db`INSERT INTO "auth_logout_token_replays" ${fixture.db.insert({
        provider: 'auth0',
        issuer: auth0Issuer,
        jtiHash: 'old',
        expiresAt: nowSeconds() - 86_400 - 10,
      })}`,
    );

    await postAuth0(await auth0Token());

    const hashes = (
      await runSql(
        Sql.readRows(
          schema.authLogoutTokenReplays,
          fixture.db`SELECT *
FROM "auth_logout_token_replays"`,
        ),
      )
    ).map((row) => row.jtiHash);
    expect(hashes).not.toContain('old');
    expect(hashes).toHaveLength(1);
  });

  it.each([
    ['a missing token', () => postAuth0(null)],
    [
      'a wrong content type',
      async () => postAuth0(await auth0Token(), { contentType: 'application/json' }),
    ],
    [
      'a duplicated token field',
      async () => {
        const token = await auth0Token();
        return postAuth0(null, { body: `logout_token=${token}&logout_token=${token}` });
      },
    ],
    ['an oversized body', () => postAuth0(null, { body: `logout_token=${'a'.repeat(9000)}` })],
    ['a garbage token', () => postAuth0('not-a-jwt')],
    ['a wrong issuer', async () => postAuth0(await auth0Token({ iss: 'https://evil.auth0.com/' }))],
    ['a wrong audience', async () => postAuth0(await auth0Token({ aud: 'other' }))],
    ['a missing event', async () => postAuth0(await auth0Token({ events: {} }))],
    ['a nonce', async () => postAuth0(await auth0Token({ nonce: 'n' }))],
    [
      'neither sub nor sid',
      async () => postAuth0(await auth0Token({ sub: undefined, sid: undefined })),
    ],
    ['a foreign signature', async () => postAuth0(await sign({}, 'JWT', otherKey.privateKey))],
  ])('answers 400 invalid_request for %s without touching sessions', async (_name, send) => {
    await insertSession('s1', 'u1', {
      loginProvider: 'auth0',
      providerSubject: 'auth0|1',
      providerSessionId: 'sid-a',
    });

    const response = await send();
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_request' });
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await sessionIds()).toEqual(['s1']);
    expect(await auditEvents()).toEqual([]);
    expect(mocks.logWarn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'auth.logout.rejected' }),
    );
  });

  it('logs rejections with a sanitized cause that omits claim values', async () => {
    await postAuth0(await auth0Token({ iss: 'https://secret-issuer.example/' }));

    const logged = JSON.stringify(mocks.logWarn.mock.calls);
    expect(logged).toContain('verification_failed');
    expect(logged).not.toContain('secret-issuer');
  });

  it('answers 500 when discovery fails and does not consume the token', async () => {
    mocks.discover.mockRejectedValue(new Error('okta_callback_failed'));

    const response = await postAuth0(await auth0Token());
    expect(response.status).toBe(500);
    expect(
      await runSql(
        Sql.readRows(
          schema.authLogoutTokenReplays,
          fixture.db`SELECT *
FROM "auth_logout_token_replays"`,
        ),
      ),
    ).toEqual([]);
    expect(mocks.logError).toHaveBeenCalled();
  });

  it('answers 500, not 400, when the signing keys cannot be loaded, and does not consume the token', async () => {
    const working = mocks.jwks;
    mocks.jwks = unavailableKeys(
      new JwksUnavailableError({ detail: { name: 'TimeoutError', code: null, message: 'x' } }),
    );
    await insertSession('s1', 'u1', {
      loginProvider: 'auth0',
      providerSubject: 'auth0|1',
      providerSessionId: 'sid-a',
    });
    const token = await auth0Token();
    const response = await postAuth0(token);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'server_error' });
    expect(
      await runSql(
        Sql.readRows(
          schema.authLogoutTokenReplays,
          fixture.db`SELECT *
FROM "auth_logout_token_replays"`,
        ),
      ),
    ).toEqual([]);
    expect(mocks.logError).toHaveBeenCalledWith(
      expect.objectContaining({ fields: { provider: 'auth0', reason: 'jwks_unavailable' } }),
    );

    mocks.jwks = working;
    expect((await postAuth0(token)).status).toBe(200);
    expect(await sessionIds()).toEqual([]);
  });

  it('rejects malformed tokens before discovery or any key fetch', async () => {
    const wrongType = await sign({ iss: auth0Issuer }, 'at+jwt');
    const wrongAlg = `${Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')}.e30.c2ln`;
    const statuses = await Promise.all(
      ['not-a-jwt', wrongType, wrongAlg].map(async (token) => (await postAuth0(token)).status),
    );
    expect(statuses).toEqual([400, 400, 400]);

    expect(mocks.discover).not.toHaveBeenCalled();
  });

  it('rejects an http or missing jwks_uri', async () => {
    mocks.discover.mockResolvedValue({
      issuer: auth0Issuer,
      jwks_uri: 'http://tenant.auth0.com/jwks',
    });
    expect((await postAuth0(await auth0Token())).status).toBe(500);

    mocks.discover.mockResolvedValue({ issuer: auth0Issuer });
    expect((await postAuth0(await auth0Token())).status).toBe(500);
  });

  it('never reads cookies or the dashboard session', async () => {
    await postAuth0(await auth0Token());
    await postAuth0('not-a-jwt');

    expect(mocks.getCookie).not.toHaveBeenCalled();
    expect(mocks.useAppSession).not.toHaveBeenCalled();
  });
});

describe('Okta global token revocation endpoint', () => {
  it('answers 404 when the feature flag is off, Okta is not configured, or the issuer is invalid', async () => {
    mocks.env = { ...mocks.env, OKTA_UNIVERSAL_LOGOUT_ENABLED: '' };
    expect((await postOkta(await oktaToken())).status).toBe(404);

    mocks.env = { ...mocks.env, OKTA_UNIVERSAL_LOGOUT_ENABLED: 'true', OKTA_CLIENT_ID: '' };
    expect((await postOkta(await oktaToken())).status).toBe(404);

    mocks.env = {
      ...mocks.env,
      OKTA_CLIENT_ID: 'okta-client',
      OKTA_UNIVERSAL_LOGOUT_ISSUER: 'http://insecure.example',
    };
    expect((await postOkta(await oktaToken())).status).toBe(404);
  });

  it.each(['GET', 'PUT', 'DELETE'])('answers 405 with Allow: POST for %s', async (method) => {
    const response = await handleOktaGlobalTokenRevocation(new Request(endpointUrl, { method }));
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('POST');
  });

  it('answers 401 without an Authorization header', async () => {
    const response = await postOkta(null);
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toBe('Bearer');
  });

  it.each([
    ['a wrong issuer', () => oktaToken({ iss: 'https://evil.okta.com' })],
    ['a wrong audience', () => oktaToken({ aud: 'https://dashboard.example/other' })],
    ['a subject other than the client id', () => oktaToken({ sub: 'other-client' })],
    ['an expired token', () => oktaToken({ exp: nowSeconds() - 300 })],
    [
      'a foreign signature',
      () => sign({ iss: oktaIssuer }, GLOBAL_TOKEN_REVOCATION_TYPE, otherKey.privateKey),
    ],
    ['a garbage token', () => Promise.resolve('not-a-jwt')],
  ])('answers 401 invalid_token for %s and leaves sessions alone', async (_name, makeToken) => {
    await insertSession('s1', 'u1');

    const response = await postOkta(await makeToken());
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toBe('Bearer error="invalid_token"');
    expect(await sessionIds()).toEqual(['s1']);
    expect(await auditEvents()).toEqual([]);
    expect(mocks.logWarn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'auth.logout.rejected' }),
    );
  });

  it('ends all sessions of the user matched by email, case-insensitively, from any provider', async () => {
    await insertSession('s1', 'u1', { loginProvider: 'okta', providerSubject: '00u1' });
    await insertSession('s2', 'u1', { loginProvider: 'google', providerSubject: 'g' });
    await insertSession('s3', 'u1');
    await insertSession('s4', 'u2', { loginProvider: 'okta', providerSubject: '00u2' });

    const response = await postOkta(await oktaToken(), {
      sub_id: { format: 'email', email: 'Ada@Example.COM' },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await sessionIds()).toEqual(['s4']);
    const [event] = await auditEvents();
    expect(event).toMatchObject({
      eventType: 'auth.logout.universal',
      actorType: 'system',
      actorLabel: 'okta',
      targetType: 'user',
      targetId: 'u1',
      payload: { provider: 'okta', sessionsRevoked: 3, subjectFormat: 'email', tokensRevoked: 0 },
    });
  });

  it('matches iss_sub against the pinned Okta identity', async () => {
    await insertSession('s1', 'u1');
    await insertSession('s2', 'u2');

    const response = await postOkta(await oktaToken(), {
      sub_id: { format: 'iss_sub', iss: `${oktaIssuer}/`, sub: '00u1' },
    });
    expect(response.status).toBe(204);
    expect(await sessionIds()).toEqual(['s2']);
    expect((await auditEvents())[0]?.payload).toMatchObject({ subjectFormat: 'iss_sub' });
  });

  it('answers 404 for an iss_sub from another issuer or with an unknown subject', async () => {
    await insertSession('s1', 'u1');

    expect(
      (
        await postOkta(await oktaToken(), {
          sub_id: { format: 'iss_sub', iss: 'https://evil.okta.com', sub: '00u1' },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await postOkta(await oktaToken(), {
          sub_id: { format: 'iss_sub', iss: oktaIssuer, sub: '00u-unknown' },
        })
      ).status,
    ).toBe(404);
    expect(await sessionIds()).toEqual(['s1']);
  });

  describe('email subjects', () => {
    it('does not resolve a user who never signed in with Okta', async () => {
      mocks.env = { ...mocks.env, OKTA_UNIVERSAL_LOGOUT_REVOKE_REGISTRY_TOKENS: 'true' };
      await runSql(
        fixture.db`INSERT INTO "user_identities" ${fixture.db.insert({
          id: 'idn-g',
          userId: 'u2',
          provider: 'google',
          providerSubject: 'g-2',
          email: 'bob@example.com',
        })}`,
      );
      await insertSession('s-bob', 'u2', { loginProvider: 'google', providerSubject: 'g-2' });
      await runSql(
        fixture.db`INSERT INTO "npm_tokens" ${fixture.db.insert({
          id: 't-bob',
          name: 't-bob',
          tokenPrefix: 'p-bob',
          tokenHash: 'h-bob',
          tokenMask: 'm-bob',
          ownerUserId: 'u2',
          kind: 'automation',
        })}`,
      );

      const response = await postOkta(await oktaToken(), {
        sub_id: { format: 'email', email: 'bob@example.com' },
      });
      expect(response.status).toBe(404);
      expect(await sessionIds()).toEqual(['s-bob']);
      const [token] = await runSql(
        Sql.readRows(
          schema.tokens,
          fixture.db`SELECT *
FROM "npm_tokens"`,
        ),
      );
      expect(token?.revokedAt).toBeNull();
      expect(await auditEvents()).toEqual([]);
    });

    it('resolves a user through the email of the linked Okta identity, not the dashboard email', async () => {
      await runSql(fixture.db`UPDATE "user_identities" SET "email" = ${'ada.okta@example.com'}
WHERE "user_identities"."id" = ${'idn-1'}`);
      await insertSession('s1', 'u1');

      expect(
        (
          await postOkta(await oktaToken(), {
            sub_id: { format: 'email', email: 'ada@example.com' },
          })
        ).status,
      ).toBe(404);
      expect(await sessionIds()).toEqual(['s1']);

      expect(
        (
          await postOkta(await oktaToken(), {
            sub_id: { format: 'email', email: 'ADA.okta@example.com' },
          })
        ).status,
      ).toBe(204);
      expect(await sessionIds()).toEqual([]);
    });

    it('answers 404 and warns without the address when several users share the Okta email', async () => {
      await runSql(
        fixture.db`INSERT INTO "user_identities" ${fixture.db.insert({
          id: 'idn-2',
          userId: 'u2',
          provider: 'okta',
          providerSubject: '00u2',
          email: 'ada@example.com',
        })}`,
      );
      await insertSession('s1', 'u1');
      await insertSession('s2', 'u2');

      expect((await postOkta(await oktaToken())).status).toBe(404);

      expect(await sessionIds()).toEqual(['s1', 's2']);
      expect(mocks.logWarn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'auth.logout.ambiguous_subject' }),
      );
      expect(JSON.stringify(mocks.logWarn.mock.calls)).not.toContain('ada@example.com');
    });
  });

  it('answers 404 for an unknown user without any change', async () => {
    const response = await postOkta(await oktaToken(), {
      sub_id: { format: 'email', email: 'nobody@example.com' },
    });
    expect(response.status).toBe(404);
    expect(await auditEvents()).toEqual([]);
  });

  it('answers 204 for a known user without sessions', async () => {
    const response = await postOkta(await oktaToken());
    expect(response.status).toBe(204);
    expect((await auditEvents())[0]?.payload).toMatchObject({ sessionsRevoked: 0 });
  });

  it.each([
    ['an unknown format', { sub_id: { format: 'phone_number', phone_number: '+1' } }],
    ['a missing sub_id', {}],
    ['an incomplete iss_sub', { sub_id: { format: 'iss_sub', iss: oktaIssuer } }],
    ['an empty email', { sub_id: { format: 'email', email: '' } }],
    ['invalid JSON', '{not json'],
    ['an array', []],
    ['an oversized body', JSON.stringify({ sub_id: { format: 'email', email: 'a'.repeat(9000) } })],
  ])('answers 400 for %s', async (_name, body) => {
    await insertSession('s1', 'u1');

    const response = await postOkta(await oktaToken(), body);
    expect(response.status).toBe(400);
    expect(await sessionIds()).toEqual(['s1']);
  });

  it('ends the sessions for a token with fractional timestamps', async () => {
    await insertSession('s1', 'u1');
    const token = await oktaToken({ iat: nowSeconds() - 0.5, exp: nowSeconds() + 300.5 });
    expect((await postOkta(token)).status).toBe(204);
    expect(await sessionIds()).toEqual([]);
  });

  it('answers 204 for a replayed token without a second audit event', async () => {
    const token = await oktaToken();
    await insertSession('s1', 'u1');
    expect((await postOkta(token)).status).toBe(204);
    await insertSession('s2', 'u1');

    expect((await postOkta(token)).status).toBe(204);

    expect(await sessionIds()).toEqual(['s2']);
    expect(await auditEvents()).toHaveLength(1);
  });

  describe('token consumption', () => {
    it('does not let a token rejected for its body be retried with another subject', async () => {
      const badBody = await oktaToken();
      const unknownUser = await oktaToken();
      await insertSession('s1', 'u1');

      expect((await postOkta(badBody, '{not json')).status).toBe(400);
      expect(
        (await postOkta(unknownUser, { sub_id: { format: 'email', email: 'nobody@example.com' } }))
          .status,
      ).toBe(404);
      // Retrying either captured token with the real subject is treated as a replay.
      expect((await postOkta(badBody)).status).toBe(204);
      expect((await postOkta(unknownUser)).status).toBe(204);

      expect(await sessionIds()).toEqual(['s1']);
      expect(await auditEvents()).toEqual([]);
      expect(mocks.logWarn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'auth.logout.replayed' }),
      );
    });

    it('consumes the token before parsing the body', async () => {
      const token = await oktaToken();
      await postOkta(token, '{not json');

      expect(
        await runSql(
          Sql.readRows(
            schema.authLogoutTokenReplays,
            fixture.db`SELECT *
FROM "auth_logout_token_replays"`,
          ),
        ),
      ).toHaveLength(1);
    });

    it('does not consume tokens that fail verification', async () => {
      await postOkta(await oktaToken({ aud: 'https://dashboard.example/other' }));

      expect(
        await runSql(
          Sql.readRows(
            schema.authLogoutTokenReplays,
            fixture.db`SELECT *
FROM "auth_logout_token_replays"`,
          ),
        ),
      ).toEqual([]);
    });

    it('answers 500 when the revocation batch fails and lets the same token be retried', async () => {
      const token = await oktaToken();
      await insertSession('s1', 'u1');
      mocks.failBatch = true;

      expect((await postOkta(token)).status).toBe(500);
      expect(mocks.logError).toHaveBeenCalled();
      expect(await sessionIds()).toEqual(['s1']);

      mocks.failBatch = false;
      expect((await postOkta(token)).status).toBe(204);
      expect(await sessionIds()).toEqual([]);
    });
  });

  describe('pending and completed token identifiers', () => {
    it('keeps the identifier pending after a failed revocation and completes it on the retry', async () => {
      const token = await oktaToken();
      await insertSession('s1', 'u1');
      mocks.failBatch = true;

      expect((await postOkta(token)).status).toBe(500);
      const [pending] = await runSql(
        Sql.readRows(
          schema.authLogoutTokenReplays,
          fixture.db`SELECT *
FROM "auth_logout_token_replays"`,
        ),
      );
      expect(pending).toMatchObject({
        status: 'pending',
        targetUserId: 'u1',
        targetSubjectFormat: 'email',
      });

      mocks.failBatch = false;
      expect((await postOkta(token)).status).toBe(204);

      expect(await sessionIds()).toEqual([]);
      const [completed] = await runSql(
        Sql.readRows(
          schema.authLogoutTokenReplays,
          fixture.db`SELECT *
FROM "auth_logout_token_replays"`,
        ),
      );
      expect(completed).toMatchObject({ status: 'completed' });
      expect(await auditEvents()).toHaveLength(1);
    });

    it('repeats the revocation for the bound user even when the retry names someone else', async () => {
      const token = await oktaToken();
      await insertSession('s1', 'u1');
      await insertSession('s2', 'u2');
      mocks.failBatch = true;
      expect((await postOkta(token)).status).toBe(500);

      mocks.failBatch = false;
      const retry = await postOkta(token, {
        sub_id: { format: 'email', email: 'bob@example.com' },
      });
      expect(retry.status).toBe(204);
      expect(await sessionIds()).toEqual(['s2']);
    });

    it('keeps retrying until a revocation commits, however many attempts fail', async () => {
      const token = await oktaToken();
      await insertSession('s1', 'u1');
      mocks.failBatch = true;

      expect((await postOkta(token)).status).toBe(500);
      expect((await postOkta(token)).status).toBe(500);
      expect(await sessionIds()).toEqual(['s1']);

      mocks.failBatch = false;
      expect((await postOkta(token)).status).toBe(204);
      expect(await sessionIds()).toEqual([]);
    });

    it('lets a pending identifier without a bound user be processed from the retry body', async () => {
      const token = await oktaToken();
      await insertSession('s1', 'u1');
      await postOkta(token, '{not json');
      await runSql(fixture.db`UPDATE "auth_logout_token_replays" SET "status" = ${'pending'}`);

      expect((await postOkta(token)).status).toBe(204);

      expect(await sessionIds()).toEqual([]);
    });

    describe('concurrent requests with the same token', () => {
      const bob = { sub_id: { format: 'email', email: 'bob@example.com' } };

      beforeEach(async () => {
        await runSql(
          fixture.db`INSERT INTO "user_identities" ${fixture.db.insert({
            id: 'idn-2',
            userId: 'u2',
            provider: 'okta',
            providerSubject: '00u2',
            email: 'bob@example.com',
          })}`,
        );
        await insertSession('s1', 'u1');
        await insertSession('s2', 'u2');
      });

      it('keeps the first bound user when a concurrent request binds another one', async () => {
        const token = await oktaToken();
        const firstBind = gateQuery('authLogoutTokenReplays.bindTarget', 1);
        const secondBind = gateQuery('authLogoutTokenReplays.bindTarget', 2);
        const firstBatch = gateQuery('authLogoutTokenReplays.applyBatch', 1);

        // A claims the token and resolves ada; B arrives while A has bound nobody yet and resolves
        // bob.
        const first = postOkta(token);
        await firstBind.reached;
        const second = postOkta(token, bob);
        await secondBind.reached;
        // A binds ada first; B's bind then has to return ada instead of binding bob.
        firstBind.release();
        await firstBatch.reached;
        secondBind.release();

        expect((await second).status).toBe(204);
        expect(await sessionIds()).toEqual(['s2']);

        firstBatch.release();
        expect((await first).status).toBe(204);

        expect(await sessionIds()).toEqual(['s2']);
        const [record] = await runSql(
          Sql.readRows(
            schema.authLogoutTokenReplays,
            fixture.db`SELECT *
FROM "auth_logout_token_replays"`,
          ),
        );
        expect(record).toMatchObject({ status: 'completed', targetUserId: 'u1' });
        // Both batches revoked ada; only the one that completed the identifier wrote the audit
        // event.
        const events = await auditEvents();
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ eventType: 'auth.logout.universal', targetId: 'u1' });
        expect(mocks.logWarn).toHaveBeenCalledWith(
          expect.objectContaining({ event: 'auth.logout.replayed' }),
        );
      });

      it('acknowledges without acting when the identifier completed before its bind', async () => {
        const token = await oktaToken();
        const firstBind = gateQuery('authLogoutTokenReplays.bindTarget', 1);
        const secondBind = gateQuery('authLogoutTokenReplays.bindTarget', 2);

        const first = postOkta(token);
        await firstBind.reached;
        const second = postOkta(token, bob);
        await secondBind.reached;
        // A binds, revokes and completes before B binds.
        firstBind.release();
        expect((await first).status).toBe(204);
        expect(await sessionIds()).toEqual(['s2']);
        secondBind.release();

        expect((await second).status).toBe(204);

        expect(await sessionIds()).toEqual(['s2']);
        const [record] = await runSql(
          Sql.readRows(
            schema.authLogoutTokenReplays,
            fixture.db`SELECT *
FROM "auth_logout_token_replays"`,
          ),
        );
        expect(record).toMatchObject({ status: 'completed', targetUserId: 'u1' });
        expect(await auditEvents()).toHaveLength(1);
      });

      it('writes one audit event when two retries of a bound identifier race', async () => {
        const token = await oktaToken();
        mocks.failBatch = true;
        expect((await postOkta(token)).status).toBe(500);
        mocks.failBatch = false;
        await insertSession('s3', 'u1');
        const firstBatch = gateQuery('authLogoutTokenReplays.applyBatch', 1);
        const secondBatch = gateQuery('authLogoutTokenReplays.applyBatch', 2);

        // Both retries see the pending identifier bound to ada and reach the batch.
        const first = postOkta(token);
        await firstBatch.reached;
        const second = postOkta(token);
        await secondBatch.reached;
        firstBatch.release();
        expect((await first).status).toBe(204);
        // A session ada opens after the first retry committed survives the second one.
        await insertSession('s4', 'u1');
        secondBatch.release();
        expect((await second).status).toBe(204);

        expect(await sessionIds()).toEqual(['s2', 's4']);
        const events = await auditEvents();
        expect(events).toHaveLength(1);
        expect(events[0]?.payload).toMatchObject({ sessionsRevoked: 2 });
      });

      it('does not complete an identifier another request bound when its own body is rejected', async () => {
        const token = await oktaToken();
        const firstBind = gateQuery('authLogoutTokenReplays.bindTarget', 1);
        const firstBatch = gateQuery('authLogoutTokenReplays.applyBatch', 1);
        const secondComplete = gateQuery('authLogoutTokenReplays.complete', 1);

        // A claims the token; B claims it while nobody is bound and its body is rejected.
        const first = postOkta(token);
        await firstBind.reached;
        const second = postOkta(token, '{not json');
        await secondComplete.reached;
        // A binds ada and waits before its batch; then B marks its rejection.
        firstBind.release();
        await firstBatch.reached;
        secondComplete.release();
        expect((await second).status).toBe(400);

        // B's rejection must not have completed the record A bound, or A's batch would do nothing.
        firstBatch.release();
        expect((await first).status).toBe(204);

        expect(await sessionIds()).toEqual(['s2']);
        const [record] = await runSql(
          Sql.readRows(
            schema.authLogoutTokenReplays,
            fixture.db`SELECT *
FROM "auth_logout_token_replays"`,
          ),
        );
        expect(record).toMatchObject({ status: 'completed', targetUserId: 'u1' });
        expect(await auditEvents()).toHaveLength(1);
      });
    });

    it('acknowledges only a completed identifier without acting', async () => {
      const token = await oktaToken();
      await insertSession('s1', 'u1');
      expect((await postOkta(token)).status).toBe(204);
      await insertSession('s2', 'u1');

      expect((await postOkta(token)).status).toBe(204);

      expect(await sessionIds()).toEqual(['s2']);
      expect(mocks.logWarn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'auth.logout.replayed' }),
      );
    });
  });

  it('answers 500, not 401, when the signing keys cannot be loaded', async () => {
    const working = mocks.jwks;
    mocks.jwks = unavailableKeys(new JwksUnavailableError({ detail: null }));
    await insertSession('s1', 'u1');
    const token = await oktaToken();
    const response = await postOkta(token);
    expect(response.status).toBe(500);
    expect(response.headers.get('WWW-Authenticate')).toBeNull();
    expect(
      await runSql(
        Sql.readRows(
          schema.authLogoutTokenReplays,
          fixture.db`SELECT *
FROM "auth_logout_token_replays"`,
        ),
      ),
    ).toEqual([]);

    mocks.jwks = working;
    expect((await postOkta(token)).status).toBe(204);
  });

  it('rejects malformed tokens before discovery or any key fetch', async () => {
    const wrongType = await sign({ iss: oktaIssuer }, 'JWT');

    expect((await postOkta('not-a-jwt')).status).toBe(401);
    expect((await postOkta(wrongType)).status).toBe(401);

    expect(mocks.discover).not.toHaveBeenCalled();
  });

  it('discovers the org issuer, defaulting to the origin of OKTA_ISSUER, and uses the override when set', async () => {
    await postOkta(await oktaToken());
    expect(mocks.discover).toHaveBeenLastCalledWith(
      expect.objectContaining({ issuer: 'https://example.okta.com' }),
      {
        rememberFailure: true,
      },
    );

    mocks.env = { ...mocks.env, OKTA_UNIVERSAL_LOGOUT_ISSUER: 'https://org.okta.com/' };
    await postOkta(await oktaToken({ iss: 'https://org.okta.com' }));
    expect(mocks.discover).toHaveBeenLastCalledWith(
      expect.objectContaining({ issuer: 'https://org.okta.com' }),
      {
        rememberFailure: true,
      },
    );
  });

  it('rejects a jwks_uri on another origin than the issuer', async () => {
    mocks.discover.mockResolvedValue({ issuer: oktaIssuer, jwks_uri: 'https://evil.example/keys' });

    expect((await postOkta(await oktaToken())).status).toBe(500);
  });

  it('never reads cookies or the dashboard session', async () => {
    await postOkta(await oktaToken());
    await postOkta(null);

    expect(mocks.getCookie).not.toHaveBeenCalled();
    expect(mocks.useAppSession).not.toHaveBeenCalled();
  });

  describe('registry token revocation', () => {
    it('leaves registry credentials alone by default', async () => {
      await seedRegistryCredentials();

      expect((await postOkta(await oktaToken())).status).toBe(204);

      expect(await registryState()).toEqual({
        npmRevoked: ['t-revoked'],
        dockerRevoked: [],
        bearers: ['b-1', 'b-2'],
      });
      expect((await auditEvents())[0]?.payload).toMatchObject({
        tokensRevoked: 0,
        registryTokensRevoked: false,
      });
    });

    it("revokes the user's npm tokens and Docker credentials and ends their bearer sessions when enabled", async () => {
      mocks.env = { ...mocks.env, OKTA_UNIVERSAL_LOGOUT_REVOKE_REGISTRY_TOKENS: 'true' };
      await seedRegistryCredentials();

      expect((await postOkta(await oktaToken())).status).toBe(204);

      expect(await registryState()).toEqual({
        npmRevoked: ['t-admin', 't-auto', 't-revoked'],
        dockerRevoked: ['c-1'],
        bearers: ['b-2'],
      });
      expect((await auditEvents())[0]?.payload).toMatchObject({
        tokensRevoked: 3,
        registryTokensRevoked: true,
      });
      const revoked = await runSql(
        Sql.readFirst(
          schema.tokens,
          fixture.db`SELECT *
FROM "npm_tokens"
WHERE "npm_tokens"."id" = ${'t-admin'}`,
        ),
      );
      expect(revoked?.revokedAt).toBeGreaterThan(nowSeconds() - 5);
    });
  });
});

describe('logout replay expiry interleavings', () => {
  for (const cleanupProvider of ['okta', 'auth0'] as const) {
    effectIt.effect(
      `keeps an in-flight Okta revocation across expiry during ${cleanupProvider} cleanup`,
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(159_000);
          yield* Effect.promise(() => insertSession('s1', 'u1'));
          const token = yield* Effect.promise(() =>
            oktaToken({ iat: 0, nbf: 0, exp: 100, jti: 'expiry-boundary' }),
          );
          const request = new Request(endpointUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: '{"sub_id":{"format":"email","email":"ada@example.com"}}',
          });
          const batch = gateQuery('authLogoutTokenReplays.applyBatch', 1);
          const first = yield* handleOktaGlobalTokenRevocationEffect().pipe(
            Effect.provide(layerFor(request)),
            Effect.forkChild,
          );
          yield* Effect.promise(() => batch.reached);
          const pending = yield* Effect.promise(() =>
            runSql(
              Sql.readRows(
                schema.authLogoutTokenReplays,
                fixture.db`SELECT *
FROM "auth_logout_token_replays"`,
              ),
            ),
          );
          expect(pending).toEqual([
            expect.objectContaining({ status: 'pending', targetUserId: 'u1', expiresAt: 160 }),
          ]);

          yield* TestClock.setTime(161_000);
          const cleanupToken = yield* Effect.promise(() =>
            cleanupProvider === 'okta'
              ? oktaToken({ iat: 161, nbf: 0, exp: 300 })
              : auth0Token({ iat: 161, exp: 300 }),
          );
          // A second valid request must run a batch to exercise cleanup. It targets bob, leaving
          // ada's session alone.
          if (cleanupProvider === 'okta') {
            yield* Effect.promise(() =>
              runSql(
                fixture.db`INSERT INTO "user_identities" ${fixture.db.insert({
                  id: 'idn-2',
                  userId: 'u2',
                  provider: 'okta',
                  providerSubject: '00u2',
                  email: 'bob@example.com',
                })}`,
              ),
            );
          }

          const cleanup =
            cleanupProvider === 'okta'
              ? new Request(endpointUrl, {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${cleanupToken}`,
                  },
                  body: '{"sub_id":{"format":"email","email":"bob@example.com"}}',
                })
              : new Request(auth0Url, {
                  method: 'POST',
                  body: new URLSearchParams({ logout_token: cleanupToken }),
                });
          const cleanupHandler =
            cleanupProvider === 'okta'
              ? handleOktaGlobalTokenRevocationEffect()
              : handleAuth0BackchannelLogoutEffect();
          const response = yield* cleanupHandler.pipe(Effect.provide(layerFor(cleanup)));
          expect(response.status).toBe(cleanupProvider === 'okta' ? 204 : 200);
          batch.release();
          expect((yield* Fiber.join(first)).status).toBe(204);
          expect(yield* Effect.promise(sessionIds)).toEqual([]);
          const events = yield* Effect.promise(auditEvents);
          expect(
            events.filter(
              (event) => event.eventType === 'auth.logout.universal' && event.targetId === 'u1',
            ),
          ).toHaveLength(1);
        }),
    );
  }

  effectIt.effect(
    'keeps a completed identifier through cleanup that runs just after its last verification',
    () =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          runSql(
            fixture.db`INSERT INTO "user_identities" ${fixture.db.insert({
              id: 'idn-2',
              userId: 'u2',
              provider: 'okta',
              providerSubject: '00u2',
              email: 'bob@example.com',
            })}`,
          ),
        );
        yield* Effect.promise(() => insertSession('s1', 'u1'));
        yield* Effect.promise(() => insertSession('s2', 'u2'));
        const token = yield* Effect.promise(() =>
          oktaToken({ iat: 0, nbf: 0, exp: 100, jti: 'completed-edge' }),
        );
        const revocation = (body: unknown) =>
          new Request(endpointUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify(body),
          });

        // The token completes for ada well inside its lifetime.
        yield* TestClock.setTime(150_000);
        const completed = yield* handleOktaGlobalTokenRevocationEffect().pipe(
          Effect.provide(
            layerFor(revocation({ sub_id: { format: 'email', email: 'ada@example.com' } })),
          ),
        );
        expect(completed.status).toBe(204);

        // A replay naming bob passes verification at the last second jose accepts (exp + 59, since
        // a token is expired once exp <= now - 60) and waits before its claim. Its completed record
        // expires at exp + 60.
        yield* TestClock.setTime(159_000);
        const claim = gateQuery('authLogoutTokenReplays.claim', 1);
        const replay = yield* handleOktaGlobalTokenRevocationEffect().pipe(
          Effect.provide(
            layerFor(revocation({ sub_id: { format: 'email', email: 'bob@example.com' } })),
          ),
          Effect.forkChild,
        );
        yield* Effect.promise(() => claim.reached);

        // At exp + 61, the first second the completed record counts as expired, another valid
        // logout runs cleanup.
        yield* TestClock.setTime(161_000);
        const cleanupToken = yield* Effect.promise(() => auth0Token({ iat: 161, exp: 300 }));
        const cleanup = yield* handleAuth0BackchannelLogoutEffect().pipe(
          Effect.provide(
            layerFor(
              new Request(auth0Url, {
                method: 'POST',
                body: new URLSearchParams({ logout_token: cleanupToken }),
              }),
            ),
          ),
        );
        expect(cleanup.status).toBe(200);
        claim.release();

        // The replay must still find the completed record: 204 without claiming the token afresh
        // for bob.
        expect((yield* Fiber.join(replay)).status).toBe(204);
        expect(yield* Effect.promise(sessionIds)).toEqual(['s2']);
        const events = yield* Effect.promise(auditEvents);
        expect(events.filter((event) => event.eventType === 'auth.logout.universal')).toEqual([
          expect.objectContaining({ targetId: 'u1' }),
        ]);
        const records = yield* Effect.promise(() =>
          runSql(
            Sql.readRows(
              schema.authLogoutTokenReplays,
              fixture.db`SELECT *
FROM "auth_logout_token_replays"
WHERE "auth_logout_token_replays"."provider" = ${'okta'}`,
            ),
          ),
        );
        expect(records).toEqual([
          expect.objectContaining({ status: 'completed', targetUserId: 'u1' }),
        ]);
      }),
  );

  it('answers 500 if the bound replay record disappears before the revocation batch', async () => {
    await insertSession('s1', 'u1');
    const token = await oktaToken();
    const batch = gateQuery('authLogoutTokenReplays.applyBatch', 1);
    const first = postOkta(token);
    await batch.reached;
    await runSql(fixture.db`DELETE FROM "auth_logout_token_replays"`);
    batch.release();

    expect((await first).status).toBe(500);
    expect(await sessionIds()).toEqual(['s1']);
    expect(await auditEvents()).toEqual([]);
  });

  it('answers 500 if the replay record disappears before target binding', async () => {
    await insertSession('s1', 'u1');
    const token = await oktaToken();
    const bind = gateQuery('authLogoutTokenReplays.bindTarget', 1);
    // The bind itself must fail: the revocation batch is never attempted for a target no record
    // holds.
    const batch = gateQuery('authLogoutTokenReplays.applyBatch', 1);
    let batchReached = false;
    void batch.reached.then(() => {
      batchReached = true;
      batch.release();
      return undefined;
    });
    const first = postOkta(token);
    await bind.reached;
    await runSql(fixture.db`DELETE FROM "auth_logout_token_replays"`);
    bind.release();

    expect((await first).status).toBe(500);
    expect(batchReached).toBe(false);
    expect(await sessionIds()).toEqual(['s1']);
    expect(await auditEvents()).toEqual([]);
  });
});

describe('Okta Universal Logout with an org issuer on another host', () => {
  it('discovers and verifies against the override host through the real discovery and key set', async () => {
    const orgIssuer = 'https://example.okta.com';
    const env: Partial<Env> = {
      ...mocks.env,
      OKTA_ISSUER: 'https://id.example.com/oauth2/default',
      OKTA_UNIVERSAL_LOGOUT_ISSUER: orgIssuer,
    };
    const jwk = {
      ...(await crypto.subtle.exportKey('jwk', signingKey.publicKey)),
      kid: 'key-1',
      alg: 'RS256',
    };
    const requests: Array<string> = [];
    const issuerFetch = (input: RequestInfo | URL) => {
      const url = requestInputUrl(input);
      requests.push(url);
      if (url === `${orgIssuer}/.well-known/openid-configuration`) {
        return jsonResponse({ issuer: orgIssuer, jwks_uri: `${orgIssuer}/oauth2/v1/keys` });
      }

      if (url === `${orgIssuer}/oauth2/v1/keys`) {
        return jsonResponse({ keys: [jwk] });
      }

      return Promise.resolve(new Response('not found', { status: 404 }));
    };
    await insertSession('s1', 'u1');
    await insertSession('s2', 'u2');
    const request = new Request(endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${await oktaToken({ iss: orgIssuer })}`,
      },
      body: JSON.stringify({ sub_id: { format: 'email', email: 'ada@example.com' } }),
    });
    const response = await runRaw(
      handleOktaGlobalTokenRevocationEffect(),
      testLayer({
        db: fixture.db,
        env,
        request,
        issuerFetch,
      }),
    );
    expect(response.status).toBe(204);
    expect(requests).toEqual([
      `${orgIssuer}/.well-known/openid-configuration`,
      `${orgIssuer}/oauth2/v1/keys`,
    ]);
    expect(await sessionIds()).toEqual(['s2']);
    expect(await auditEvents()).toEqual([
      expect.objectContaining({ eventType: 'auth.logout.universal', targetId: 'u1' }),
    ]);
  });
});
