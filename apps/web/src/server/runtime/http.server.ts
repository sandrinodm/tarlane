import { Duration } from 'effect';
import * as HttpCookies from 'effect/http/Cookies';
import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Per-dispatch state. The runtime can be shared, the HTTP exchange cannot.
 */
const exchange = new AsyncLocalStorage<{ request: Request; headers: Headers }>();

/**
 * Returns the active HTTP exchange, including across nested Effect fibers.
 */
function current() {
  const value = exchange.getStore();
  if (!value) {
    throw new TypeError('Missing dashboard request context');
  }

  return value;
}

/**
 * Binds response metadata to the request that produced it.
 */
export function dispatch(request: Request, handle: () => Promise<Response>) {
  const headers = new Headers();
  return exchange.run({ request, headers }, async () => {
    const response = await handle();
    const outgoing = new Headers(response.headers);
    for (const [key, value] of headers) {
      if (key.toLowerCase() !== 'set-cookie') {
        outgoing.set(key, value);
      }
    }

    for (const cookie of headers.getSetCookie()) {
      outgoing.append('Set-Cookie', cookie);
    }

    return new Response(request.method === 'HEAD' ? null : response.body, {
      status: response.status,
      headers: outgoing,
    });
  });
}

/**
 * Server context of the current Worker invocation.
 */
export const getRequest = () => current().request;

/**
 * Read the sealed value. The session services authenticate and decode its payload.
 */
export function getCookie(name: string) {
  return HttpCookies.parseHeader(getRequest().headers.get('Cookie') ?? '')[name];
}

/**
 * Cookie lifetimes passed by the dashboard are in seconds.
 */
export function setCookie(
  name: string,
  value: string,
  options: {
    maxAge?: number;
    secure?: boolean;
    httpOnly?: boolean;
    path?: string;
    sameSite?: 'strict' | 'lax' | 'none';
  },
) {
  const { maxAge, ...attributes } = options;
  const cookie = HttpCookies.makeCookieUnsafe(name, value, {
    ...attributes,
    maxAge: maxAge === undefined ? undefined : Duration.seconds(maxAge),
  });
  current().headers.append('Set-Cookie', HttpCookies.serializeCookie(cookie));
}

/**
 * Expire a cookie with the same scope as the one that was issued.
 */
export function deleteCookie(name: string, options: Parameters<typeof setCookie>[2]) {
  setCookie(name, '', { ...options, maxAge: 0 });
}

/**
 * Adds a response header without mutating an immutable redirect.
 */
export function setResponseHeader(name: string, value: string) {
  current().headers.set(name, value);
}
