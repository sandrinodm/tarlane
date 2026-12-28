import type { Mock } from 'vite-plus/test';

import { Ids } from '@tarlane/crypto';
import { layerFixedClock } from '@tarlane/workers/test';
import { Effect, Layer, ManagedRuntime, Schema } from 'effect';

import type { OAuthProvider, OAuthState } from '../server/auth/oauth-state.server.ts';
import type { AppSessionData } from '../server/auth/session.server.ts';
import type { Env } from '../server/env.server.ts';
import type { CookieOptions } from '../server/runtime/request.server.ts';
import type { AuthAuditInput } from '../server/services/audit-logs.service.ts';
import type { CreateSessionInput, SessionRejection } from '../server/services/sessions.service.ts';
import type { LoginUser } from '../server/services/users.service.ts';
import type { RecordedLog } from './runtime.ts';

import { readOAuthStateCookie, setOAuthStateCookie } from '../server/auth/oauth-state.server.ts';
import { Session } from '../server/auth/session.server.ts';
import { WebConfig } from '../server/runtime/config.server.ts';
import { Cookies } from '../server/runtime/request.server.ts';
import { AuditLogs } from '../server/services/audit-logs.service.ts';
import { Sessions } from '../server/services/sessions.service.ts';
import { ProviderIdentityError, Users } from '../server/services/users.service.ts';
import { RecordedLogs, testEnv } from './runtime.ts';

/**
 * Session secret every auth route spec runs with.
 */
const AUTH_SPEC_SESSION_SECRET = 'session-secret-0123456789abcdef0123456789';

/**
 * Time every auth route spec runs at, in epoch milliseconds.
 */
const AUTH_SPEC_NOW_MILLISECONDS = 1_778_000_000_000;

/**
 * A cookie write seen by the cookie store.
 */
type CookieWrite = {
  /**
   * Whether the cookie was set or deleted.
   */
  action: 'set' | 'delete';

  /**
   * Cookie name.
   */
  name: string;

  /**
   * Value written; undefined for deletions.
   */
  value: string | undefined;

  /**
   * Attributes passed along.
   */
  options: CookieOptions;
};

/**
 * Browser-like cookie jar for auth route specs: reads see the initial values, and every write is
 * recorded in order.
 */
export type CookieStore = {
  /**
   * Cookies the request carries.
   */
  values: Map<string, string>;

  /**
   * Writes and deletions, oldest first.
   */
  written: Array<CookieWrite>;

  /**
   * `Cookies` service over this store.
   */
  layer: Layer.Layer<Cookies>;
};

/**
 * Creates an empty cookie store.
 */
export function createCookieStore(): CookieStore {
  const values = new Map<string, string>();
  const written: Array<CookieWrite> = [];
  return {
    values,
    written,
    layer: Layer.succeed(
      Cookies,
      Cookies.of({
        get: (name) => Effect.sync(() => values.get(name)),
        set: (name, value, options) =>
          Effect.sync(() => {
            written.push({ action: 'set', name, value, options });
          }),
        delete: (name, options) =>
          Effect.sync(() => {
            written.push({ action: 'delete', name, value: undefined, options });
          }),
      }),
    ),
  };
}

/**
 * Scripted collaborators of the login callback, as spies a spec can program.
 */
export type AuthRouteMocks = {
  /**
   * `Sessions.create`.
   */
  createUserSession: Mock<(input: CreateSessionInput) => Promise<string | null> | string | null>;

  /**
   * `Sessions.explainRejection`; an unknown cause when omitted.
   */
  explainSessionRejection?: Mock<(input: CreateSessionInput) => SessionRejection>;

  /**
   * `Users.findByEmail`.
   */
  findUserByEmail: Mock<(email: string) => Promise<LoginUser | null> | LoginUser | null>;

  /**
   * `Users.linkIdentity`.
   */
  linkUserIdentity: Mock<(input: unknown) => Promise<string> | string>;

  /**
   * `Session.data`; the browser has no session when omitted.
   */
  sessionData?: Mock<() => AppSessionData>;

  /**
   * `Sessions.revoke`.
   */
  revokeUserSession?: Mock<(token: string) => void>;

  /**
   * `Session.update`.
   */
  sessionUpdate: Mock<(data: AppSessionData) => void>;

  /**
   * `AuditLogs.writeAuth`.
   */
  writeAuthAuditLog: Mock<(input: AuthAuditInput) => Promise<string> | string>;

  /**
   * Warn-level log entries, in the shape the Promise code logged them.
   */
  logWarn: Mock<(entry: unknown) => void>;

  /**
   * Error-level log entries, in the shape the Promise code logged them.
   */
  logError: Mock<(entry: unknown) => void>;
};

/**
 * Managed runtime backing auth route specs.
 */
export type AuthRouteRuntime = ManagedRuntime.ManagedRuntime<
  AuditLogs | Cookies | Ids | RecordedLogs | Session | Sessions | Users | WebConfig,
  never
>;

/**
 * Builds the runtime a route runs on: the real session secret handling, clock and cookie store,
 * scripted users, sessions and audit logs.
 */
export function buildAuthRouteRuntime(
  mocks: AuthRouteMocks,
  store: CookieStore,
  env: Partial<Env>,
): AuthRouteRuntime {
  const scripted = scriptedServices(mocks);
  return ManagedRuntime.make(
    Layer.mergeAll(
      scripted,
      store.layer,
      Ids.layer,
      RecordedLogs.layer,
      WebConfig.layerFromEnv({
        ...testEnv,
        SESSION_SECRET: AUTH_SPEC_SESSION_SECRET,
        ...env,
      }),
      layerFixedClock(AUTH_SPEC_NOW_MILLISECONDS),
    ),
  );
}

/**
 * Outcome of one identity link: the linked id, or the error the database raised.
 */
type LinkOutcome = { readonly id: string } | { readonly error: unknown };

/**
 * Turns a link outcome into an Effect. An ownership conflict stays a typed failure, and any other
 * error the database throws is a defect.
 */
function linkedIdentity(outcome: LinkOutcome): Effect.Effect<string, ProviderIdentityError> {
  if (!('error' in outcome)) {
    return Effect.succeed(outcome.id);
  }

  if (Schema.is(ProviderIdentityError)(outcome.error)) {
    return Effect.fail(outcome.error);
  }

  return Effect.die(outcome.error);
}

/**
 * The services a route spec scripts by hand: users, sessions, audit logs and the request session.
 * Each one answers from the spec's mocks.
 */
function scriptedServices(mocks: AuthRouteMocks) {
  return Layer.mergeAll(
    Layer.succeed(
      Users,
      Users.of({
        findByEmail: (email) => Effect.promise(() => Promise.resolve(mocks.findUserByEmail(email))),
        linkIdentity: (input) =>
          Effect.promise(() =>
            Promise.resolve(mocks.linkUserIdentity(input)).then(
              (id) => ({ id }),
              (error: unknown) => ({ error }),
            ),
          ).pipe(Effect.flatMap(linkedIdentity)),
      }),
    ),
    Layer.succeed(
      Sessions,
      Sessions.of({
        newToken: Effect.succeed('session-id'),
        create: (input) => Effect.promise(() => Promise.resolve(mocks.createUserSession(input))),
        explainRejection: (input) =>
          Effect.sync(() => mocks.explainSessionRejection?.(input) ?? 'session_rejected'),
        loadUser: () => Effect.succeed(null),
        revoke: (token) =>
          Effect.sync(() => {
            mocks.revokeUserSession?.(token);
          }),
      }),
    ),
    Layer.succeed(
      AuditLogs,
      AuditLogs.of({
        write: () => Effect.succeed('evt'),
        writeAuth: (input) => Effect.promise(() => Promise.resolve(mocks.writeAuthAuditLog(input))),
      }),
    ),
    Layer.succeed(
      Session,
      Session.of({
        data: Effect.sync(() => mocks.sessionData?.() ?? {}),
        update: (data) =>
          Effect.sync(() => {
            mocks.sessionUpdate(data);
          }),
        clear: Effect.void,
      }),
    ),
  );
}

/**
 * Reads what the runtime's recording logger saw so far.
 */
export function readRecordedLogs(runtime: AuthRouteRuntime): Array<RecordedLog> {
  return runtime.runSync(RecordedLogs.use((logs) => Effect.succeed([...logs.entries])));
}

/**
 * Forwards the recorded Effect logs to the log spies, in the shape the Promise code logged them: `{
 * event, fields, msg, err? }`.
 */
export function forwardLogs(
  entries: ReadonlyArray<RecordedLog>,
  mocks: Pick<AuthRouteMocks, 'logWarn' | 'logError'>,
) {
  for (const entry of entries) {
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
}

/**
 * Run the same provider endpoint used by the Worker with a fresh request.
 */
export function runRouteGet(route: (request: Request) => Promise<Response>, url: string) {
  return route(new Request(url));
}
/**
 * Cookie name the OAuth state of a provider is stored under.
 */
function oauthStateCookieName(provider: OAuthProvider): string {
  return `__Host-tarlane_oauth_${provider}`;
}

/**
 * Web config for the cookie helpers, with the spec session secret and the test environment.
 */
function specWebConfigLayer() {
  return WebConfig.layerFromEnv({ ...testEnv, SESSION_SECRET: AUTH_SPEC_SESSION_SECRET });
}

/**
 * Seals an OAuth state exactly as the login start does and puts it in the store as the cookie the
 * browser sends back to the callback.
 */
export async function sealStateCookie(store: CookieStore, state: OAuthState): Promise<void> {
  const sealer = createCookieStore();
  await Effect.runPromise(
    setOAuthStateCookie(state).pipe(
      Effect.provide(Layer.mergeAll(sealer.layer, Ids.layer, specWebConfigLayer())),
    ),
  );
  const sealed = sealer.written.find((write) => write.action === 'set');
  if (sealed?.value === undefined) {
    throw new Error('the OAuth state was not sealed');
  }

  store.values.set(oauthStateCookieName(state.provider), sealed.value);
}

/**
 * Opens the OAuth state cookie a login start wrote, or null when none was written.
 */
export async function writtenStateCookie(
  store: CookieStore,
  provider: OAuthProvider,
): Promise<OAuthState | null> {
  const write = store.written.findLast(
    (entry) => entry.action === 'set' && entry.name === oauthStateCookieName(provider),
  );
  if (write?.value === undefined) {
    return null;
  }

  const reader = createCookieStore();
  reader.values.set(oauthStateCookieName(provider), write.value);

  return Effect.runPromise(
    readOAuthStateCookie(provider).pipe(
      Effect.provide(
        Layer.mergeAll(
          reader.layer,
          specWebConfigLayer(),
          layerFixedClock(AUTH_SPEC_NOW_MILLISECONDS),
        ),
      ),
    ),
  );
}

/**
 * Whether the state cookie of a provider was cleared.
 */
export function stateCookieCleared(store: CookieStore, provider: OAuthProvider): boolean {
  return store.written.some(
    (entry) => entry.action === 'delete' && entry.name === oauthStateCookieName(provider),
  );
}
