import { clientIpAddress, requestPath, userAgent } from '@tarlane/workers';
import { Context, Effect, Layer } from 'effect';

import {
  deleteCookie,
  getCookie,
  getRequest,
  setCookie,
  setResponseHeader,
} from './http.server.ts';

/**
 * Cookie attributes accepted when writing or deleting a cookie.
 */
export type CookieOptions = NonNullable<Parameters<typeof setCookie>[2]>;

/**
 * The request being handled and the facts about it that logs and audit rows record.
 */
export class CurrentRequest extends Context.Service<
  CurrentRequest,
  {
    /**
     * The `Request` being handled.
     */
    readonly request: Effect.Effect<Request>;

    /**
     * Client address from `CF-Connecting-IP`, or null when absent.
     */
    readonly ipAddress: Effect.Effect<string | null>;

    /**
     * The `User-Agent` header, if sent.
     */
    readonly userAgent: Effect.Effect<string | null>;

    /**
     * Pathname only, never the query string.
     */
    readonly path: Effect.Effect<string>;
  }
>()('@tarlane/web/CurrentRequest') {
  /**
   * Resolves the request from the asynchronous request context each time it is asked, so one layer
   * serves every request.
   */
  static readonly layer: Layer.Layer<CurrentRequest> = Layer.sync(CurrentRequest, () =>
    makeCurrentRequest(Effect.sync(() => getRequest())),
  );

  /**
   * Serves a fixed request, for API routes and specs that do not rely on the async request context.
   */
  static layerFor(request: Request): Layer.Layer<CurrentRequest> {
    return Layer.succeed(CurrentRequest, makeCurrentRequest(Effect.succeed(request)));
  }

  /**
   * Fixed request for specs.
   */
  static layerTest(request: Request): Layer.Layer<CurrentRequest> {
    return CurrentRequest.layerFor(request);
  }
}

/**
 * Derives the request facts from an effect that yields the request.
 */
function makeCurrentRequest(request: Effect.Effect<Request>): CurrentRequest['Service'] {
  return CurrentRequest.of({
    request,
    ipAddress: Effect.map(request, clientIpAddress),
    userAgent: Effect.map(request, userAgent),
    path: Effect.map(request, requestPath),
  });
}

/**
 * Request cookies and the `Set-Cookie` headers of the response.
 */
export class Cookies extends Context.Service<
  Cookies,
  {
    /**
     * Reads a request cookie.
     */
    readonly get: (name: string) => Effect.Effect<string | undefined>;

    /**
     * Writes a response cookie.
     */
    readonly set: (name: string, value: string, options: CookieOptions) => Effect.Effect<void>;

    /**
     * Expires a cookie in the response.
     */
    readonly delete: (name: string, options: CookieOptions) => Effect.Effect<void>;
  }
>()('@tarlane/web/Cookies') {
  /**
   * Cookie access through the asynchronous request context.
   */
  static readonly layer: Layer.Layer<Cookies> = Layer.succeed(
    Cookies,
    Cookies.of({
      get: (name) => Effect.sync(() => getCookie(name)),
      set: (name, value, options) => Effect.sync(() => setCookie(name, value, options)),
      delete: (name, options) => Effect.sync(() => deleteCookie(name, options)),
    }),
  );

  /**
   * In-memory jar for specs; `CookieJar` exposes what was written.
   */
  static layerTest(
    initial: Readonly<Record<string, string>> = {},
  ): Layer.Layer<Cookies | CookieJar> {
    return Layer.effectContext(
      Effect.sync(() => {
        const values = new Map(Object.entries(initial));
        const written: Array<RecordedCookie> = [];
        return Context.make(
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
        ).pipe(Context.add(CookieJar, { written }));
      }),
    );
  }
}

/**
 * A cookie write recorded by the test jar.
 */
export type RecordedCookie = {
  /**
   * Whether the cookie was set or deleted.
   */
  readonly action: 'set' | 'delete';

  /**
   * Cookie name.
   */
  readonly name: string;

  /**
   * Value written; `undefined` for deletions.
   */
  readonly value: string | undefined;

  /**
   * Attributes passed along.
   */
  readonly options: CookieOptions;
};

/**
 * Cookie writes seen by `Cookies.layerTest`, in order.
 */
export class CookieJar extends Context.Service<
  CookieJar,
  {
    /**
     * Writes and deletions, oldest first.
     */
    readonly written: Array<RecordedCookie>;
  }
>()('@tarlane/web/CookieJar') {}

/**
 * Response headers set by handlers.
 */
export class ResponseHeaders extends Context.Service<
  ResponseHeaders,
  {
    /**
     * Sets a response header, replacing any earlier value.
     */
    readonly set: (name: string, value: string) => Effect.Effect<void>;
  }
>()('@tarlane/web/ResponseHeaders') {
  /**
   * Header writes through the asynchronous request context.
   */
  static readonly layer: Layer.Layer<ResponseHeaders> = Layer.succeed(
    ResponseHeaders,
    ResponseHeaders.of({
      set: (name, value) => Effect.sync(() => setResponseHeader(name, value)),
    }),
  );

  /**
   * Recording headers for specs; `RecordedHeaders` exposes what was set.
   */
  static layerTest(): Layer.Layer<ResponseHeaders | RecordedHeaders> {
    return Layer.effectContext(
      Effect.sync(() => {
        const headers = new Headers();
        return Context.make(
          ResponseHeaders,
          ResponseHeaders.of({
            set: (name, value) =>
              Effect.sync(() => {
                headers.set(name, value);
              }),
          }),
        ).pipe(Context.add(RecordedHeaders, { headers }));
      }),
    );
  }
}

/**
 * Headers set during a spec run.
 */
export class RecordedHeaders extends Context.Service<
  RecordedHeaders,
  {
    /**
     * Response headers set by the handler.
     */
    readonly headers: Headers;
  }
>()('@tarlane/web/RecordedHeaders') {}
