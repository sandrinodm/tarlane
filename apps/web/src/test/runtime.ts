import type { Env } from '@/server/env.server.ts';
import type { AuthenticatedUser } from '@/server/runtime/current-user.server.ts';
import type { WebServices } from '@/server/runtime/layer.server.ts';
import type { CookieJar, RecordedHeaders } from '@/server/runtime/request.server.ts';
import type { HandlerError } from '@/server/runtime/thrown.server.ts';
import type { DatabaseClient } from '@tarlane/db/d1';

import { IssuerHttp } from '@/server/auth/issuer-http.server.ts';
import { Jwks } from '@/server/auth/logout-token.server.ts';
import { OidcDiscovery } from '@/server/auth/oidc-discovery.server.ts';
import { Session } from '@/server/auth/session.server.ts';
import { WebConfig } from '@/server/runtime/config.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { Cookies, CurrentRequest, ResponseHeaders } from '@/server/runtime/request.server.ts';
import { isUnexpected, toThrown } from '@/server/runtime/thrown.server.ts';
import { AuditLogs } from '@/server/services/audit-logs.service.ts';
import { DockerGrants } from '@/server/services/docker-repository-grants.service.ts';
import { IdpLogout } from '@/server/services/idp-logout.service.ts';
import { PublishGrants } from '@/server/services/publish-grants.service.ts';
import { Sessions } from '@/server/services/sessions.service.ts';
import { Users } from '@/server/services/users.service.ts';
import { Hashing, Ids } from '@tarlane/crypto';
import { Database, DatabaseError, makeDatabase } from '@tarlane/db/d1';
import { layerHttpClient } from '@tarlane/net/client';
import { PublicFetch } from '@tarlane/net/effect';
import { makeObjectStorage, ObjectStorage, StorageError } from '@tarlane/storage';
import { layerMemoryObjectStorage } from '@tarlane/storage/test';
import { layerFixedClock } from '@tarlane/workers/test';
import {
  Cause,
  Context,
  Effect,
  Exit,
  Layer,
  Logger,
  ManagedRuntime,
  References,
  Schema,
} from 'effect';

import type { RegistryManagementFixture } from './test-utils.ts';

import {
  createUnusedD1,
  createUnusedR2,
  layerTestObjectStorage,
  makeTestR2Object,
  makeTestR2ObjectBody,
} from './bindings.ts';

export { layerTestObjectStorage, makeTestR2Object, makeTestR2ObjectBody };

/**
 * Length in characters of the session secret the test environment uses.
 */
const TEST_SESSION_SECRET_LENGTH = 32;

/**
 * Administrator used when a spec does not name a user.
 */
export const testAdmin: AuthenticatedUser = createTestAdmin();

/**
 * A complete environment for specs: nothing optional is configured.
 */
export const testEnv: Env = createTestEnv();

/**
 * Builds the default administrator.
 */
function createTestAdmin(): AuthenticatedUser {
  return { id: 'operator-a', email: 'admin@example.com', displayName: null, role: 'admin' };
}

/**
 * Runtime type guard for {@link DatabaseError}.
 */
const isDatabaseError = Schema.is(DatabaseError);

/**
 * Runtime type guard for {@link StorageError}.
 */
const isStorageError = Schema.is(StorageError);

/**
 * Runtime type guard for JSON values recorded in log annotations.
 */
const isJsonValue = Schema.is(Schema.Json);

/**
 * Builds the default test environment.
 */
function createTestEnv(): Env {
  return {
    DB: createUnusedD1(),
    BUCKET: createUnusedR2(),
    APP_PUBLIC_URL: 'https://app.example.com',
    NPM_REGISTRY_PUBLIC_URL: 'https://registry.example.com',
    DOCKER_REGISTRY_PUBLIC_URL: '',
    DOCKER_ENABLE_DELETE: '',
    OIDC_AUDIENCE: 'npm:registry.example.com',
    SESSION_SECRET: 'x'.repeat(TEST_SESSION_SECRET_LENGTH),
    GOOGLE_CLIENT_ID: '',
    GOOGLE_CLIENT_SECRET: '',
    GITHUB_CLIENT_ID: '',
    GITHUB_CLIENT_SECRET: '',
    OKTA_ISSUER: '',
    OKTA_CLIENT_ID: '',
    OKTA_CLIENT_SECRET: '',
    AUTH0_ISSUER: '',
    AUTH0_CLIENT_ID: '',
    AUTH0_CLIENT_SECRET: '',
  };
}

/**
 * Options for a handler test run.
 */
export type TestContext = {
  /**
   * Database from `createRegistryManagementFixture().db`.
   */
  db: RegistryManagementFixture['db'];

  /**
   * Signed-in user: the default administrator when omitted, `null` for an anonymous request.
   */
  user?: AuthenticatedUser | null;

  /**
   * Fake R2 bucket; an in-memory object storage is used when omitted.
   */
  bucket?: Partial<R2Bucket>;

  /**
   * Custom `ObjectStorage` layer; takes precedence over `bucket` when provided.
   */
  storage?: Layer.Layer<ObjectStorage>;

  /**
   * Environment values merged over a complete default test environment.
   */
  env?: Partial<Env>;

  /**
   * The request being handled; a plain GET of the app origin when omitted.
   */
  request?: Request;

  /**
   * Request cookies.
   */
  cookies?: Record<string, string>;

  /**
   * Fixed current time in milliseconds. The real clock is used when omitted, so specs that pin
   * `Date` with fake timers keep working.
   */
  now?: number;

  /**
   * Transport behind identity-provider requests (discovery, JWKS, token and userinfo endpoints).
   * The issuer host restriction runs before it. Defaults to the global `fetch`, resolved at call
   * time.
   */
  issuerFetch?: typeof fetch;
};

/**
 * A log entry recorded by `RecordedLogs`.
 */
export type RecordedLog = {
  /**
   * Effect log level, such as `Warn` or `Error`.
   */
  readonly level: string;

  /**
   * Joined message parts.
   */
  readonly message: string;

  /**
   * The `event` annotation.
   */
  readonly event: unknown;

  /**
   * Every annotation of the entry, `event` included.
   */
  readonly annotations: Schema.JsonObject;

  /**
   * The squashed failure of the entry's cause, when it has one.
   */
  readonly error: unknown;
};

/**
 * Converts Effect log annotation entries into a JSON-compatible object for test assertions.
 */
function toRecordedAnnotations(
  entries: ReadonlyArray<readonly [string, unknown]>,
): Schema.JsonObject {
  const result: Record<string, Schema.Json> = {};
  for (const [key, value] of entries) {
    if (isJsonValue(value)) {
      result[key] = value;
    } else if (value !== undefined) {
      result[key] =
        typeof value === 'bigint' ? value.toString() : Object.prototype.toString.call(value);
    }
  }

  return result;
}

/**
 * Log entries written during a spec run, oldest first.
 */
export class RecordedLogs extends Context.Service<
  RecordedLogs,
  {
    /**
     * Entries recorded so far.
     */
    readonly entries: Array<RecordedLog>;
  }
>()('@tarlane/web/RecordedLogs') {
  /**
   * Replaces the logger with one that records every entry.
   */
  static readonly layer: Layer.Layer<RecordedLogs> = Layer.unwrap(
    Effect.sync(() => {
      const entries: Array<RecordedLog> = [];
      const logger = Logger.make<unknown, void>(({ cause, fiber, logLevel, message }) => {
        const annotations = toRecordedAnnotations(
          Object.entries(fiber.getRef(References.CurrentLogAnnotations)),
        );
        entries.push({
          level: logLevel,
          message: (Array.isArray(message) ? message : [message]).map(String).join(' '),
          event: annotations.event,
          annotations,
          error: cause.reasons.length > 0 ? Cause.squash(cause) : undefined,
        });
      });
      return Layer.merge(Layer.succeed(RecordedLogs, { entries }), Logger.layer([logger]));
    }),
  );
}

/**
 * Every service built from in-memory parts except `CurrentUser`, so a spec can choose between the
 * real session-backed user and a fixed one.
 */
export function testServices(
  context: Omit<TestContext, 'user'>,
): Layer.Layer<Exclude<WebServices, CurrentUser> | CookieJar | RecordedHeaders | RecordedLogs> {
  const database = Layer.succeed(Database, makeDatabase(context.db, createUnusedD1()));
  const storage =
    context.storage ??
    (context.bucket === undefined
      ? layerMemoryObjectStorage
      : Layer.succeed(ObjectStorage, makeObjectStorage(createUnusedR2(context.bucket))));
  const base = Layer.mergeAll(
    database,
    storage,
    Hashing.layer,
    Ids.layer,
    layerHttpClient,
    WebConfig.layerFromEnv({ ...testEnv, ...context.env }),
    CurrentRequest.layerTest(context.request ?? new Request(testEnv.APP_PUBLIC_URL)),
    Cookies.layerTest(context.cookies),
    ResponseHeaders.layerTest(),
    RecordedLogs.layer,
    context.issuerFetch === undefined
      ? Layer.empty
      : Layer.succeed(PublicFetch, context.issuerFetch),
  );
  const services = Layer.mergeAll(
    Session.layer,
    Sessions.layer,
    AuditLogs.layer,
    DockerGrants.layer,
    PublishGrants.layer,
    Users.layer,
    IdpLogout.layer,
    Layer.mergeAll(OidcDiscovery.layer, Jwks.layer).pipe(
      Layer.provideMerge(IssuerHttp.layerFromConfig),
    ),
  ).pipe(Layer.provideMerge(base));
  return context.now === undefined
    ? services
    : services.pipe(Layer.provideMerge(layerFixedClock(context.now)));
}

/**
 * The full services layer for a spec, with a fixed current user.
 */
export function testLayer(
  context: TestContext,
): Layer.Layer<WebServices | CookieJar | RecordedHeaders | RecordedLogs> {
  return CurrentUser.layerTest(context.user === undefined ? testAdmin : context.user).pipe(
    Layer.provideMerge(testServices(context)),
  );
}

/**
 * Managed runtime wrapping {@link testServices} for specs that swap `CurrentUser` per call while
 * keeping deterministic `Ids` monotonic across calls in one test.
 */
export type TestServicesRuntime = ManagedRuntime.ManagedRuntime<
  Layer.Success<ReturnType<typeof testServices>>,
  never
>;

/**
 * Builds a managed runtime over {@link testServices} for multi-call handler specs.
 */
export function makeTestServicesRuntime(context: TestContext): TestServicesRuntime {
  return ManagedRuntime.make(testServices(context));
}

/**
 * Managed runtime wrapping {@link testLayer} for wire specs that invoke exported operations through
 * the bridge.
 */
export type TestWebRuntime = ManagedRuntime.ManagedRuntime<
  WebServices | CookieJar | RecordedHeaders | RecordedLogs,
  never
>;

/**
 * Builds a managed runtime over {@link testLayer} for wire specs.
 */
export function makeTestRuntime(context: TestContext): TestWebRuntime {
  return ManagedRuntime.make(testLayer(context));
}

/**
 * Builds a managed runtime over a custom layer for bridge and logging specs.
 */
export function makeTestRuntimeWithLayer<R>(
  layer: Layer.Layer<R>,
): ManagedRuntime.ManagedRuntime<R, never> {
  return ManagedRuntime.make(layer);
}

/**
 * Runs a handler effect against the test services and resolves its value, or rejects with exactly
 * what `runDashboard` throws: an unexpected failure rejects with the generic reference message
 * (reference `unavailable`), so a spec sees what the browser sees. Use {@link runTestUnmapped} to
 * assert on the original error instead.
 */
export function runTest<A>(
  effect: Effect.Effect<A, HandlerError, WebServices | CookieJar | RecordedHeaders | RecordedLogs>,
  context: TestContext,
): Promise<A> {
  return runWithLayer(effect, testLayer(context));
}

/**
 * Runs a handler effect against a layer a spec assembled itself, settling exactly like
 * `runDashboard` (see {@link runTest}).
 */
export async function runWithLayer<A, R>(
  effect: Effect.Effect<A, HandlerError, R>,
  layer: Layer.Layer<R>,
): Promise<A> {
  const exit = await Effect.runPromiseExit(effect.pipe(Effect.provide(layer)));
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }

  throw toThrown(exit.cause);
}

/**
 * Like {@link runTest}, but an unexpected failure rejects with its original error (a failed query
 * with the driver error beneath it) instead of the generic message the browser gets, for specs that
 * assert on the cause. Expected failures settle as with `runTest`.
 */
export function runTestUnmapped<A>(
  effect: Effect.Effect<A, HandlerError, WebServices | CookieJar | RecordedHeaders | RecordedLogs>,
  context: TestContext,
): Promise<A> {
  return runWithLayerUnmapped(effect, testLayer(context));
}

/**
 * Like {@link runWithLayer}, but an unexpected failure rejects with its original error (see
 * {@link runTestUnmapped}).
 */
export async function runWithLayerUnmapped<A, R>(
  effect: Effect.Effect<A, HandlerError, R>,
  layer: Layer.Layer<R>,
): Promise<A> {
  const exit = await Effect.runPromiseExit(effect.pipe(Effect.provide(layer)));
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }

  if (!isUnexpected(exit.cause)) {
    throw toThrown(exit.cause);
  }

  const defect = Cause.squash(exit.cause);
  throw isDatabaseError(defect) || isStorageError(defect) ? defect.cause : defect;
}

/**
 * Runs any effect against a layer a spec assembled itself and settles with its raw outcome: the
 * value, or a rejection with the first failure (or defect) as is. For code whose failures are not
 * client-facing handler errors, such as login steps, whose error `message` and `cause` specs assert
 * on directly.
 */
export async function runRaw<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  layer: Layer.Layer<R>,
): Promise<A> {
  const exit = await Effect.runPromiseExit(effect.pipe(Effect.provide(layer)));
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }

  throw Cause.squash(exit.cause);
}

/**
 * Runs a service effect over an Effect SQL client a spec built itself (for example from a bare
 * in-memory SQLite database), with live hashing and ids.
 *
 * It settles like `runDashboard`: it resolves with the value, or rejects with what the bridge
 * throws, so a failed query rejects with the generic reference message and a client-facing failure
 * becomes an `Error` with its message.
 */
export function runWithClient<A, R>(
  client: DatabaseClient,
  effect: Effect.Effect<A, HandlerError, R>,
  services: Layer.Layer<R, never, Database | Hashing | Ids>,
): Promise<A> {
  const infrastructure = Layer.mergeAll(
    Layer.succeed(Database, makeDatabase(client, createUnusedD1())),
    Hashing.layer,
    Ids.layer,
  );
  return runWithLayer(effect, services.pipe(Layer.provideMerge(infrastructure)));
}
