import { WebError } from '@/server/runtime/errors.server.ts';
import { isPublicHostname } from '@tarlane/net';
import { Effect } from 'effect';

import { parseUrl, REDACTED_USERINFO } from './redaction.server.ts';

/**
 * Message shown when an upstream registry URL cannot be parsed.
 */
const UPSTREAM_URL_INVALID_MESSAGE = 'Upstream registry URL must be a valid URL';

/**
 * Message shown when an upstream registry URL is not https.
 */
const UPSTREAM_URL_SCHEME_MESSAGE = 'Upstream registry URL must use https';

/**
 * Message shown when an upstream registry URL names a private or internal host.
 */
const UPSTREAM_URL_HOST_MESSAGE = 'Upstream registry URL must use a public hostname';

/**
 * Message shown when the redacted credentials marker cannot be resolved.
 */
const UPSTREAM_URL_REDACTED_MESSAGE =
  'Upstream registry URL has hidden credentials that cannot be kept. ' +
  'Enter the credentials again as https://user:password@host/, or remove "***@" to drop them';

/**
 * Normalizes every upstream registry URL of a decoded settings request.
 *
 * The first URL that is not a public https URL fails the request with its own message. Query and
 * fragment are dropped and a trailing slash is added; user information is left for
 * `resolveUpstreamCredentials`.
 */
export const normalizeUpstreamUrls = Effect.fnUntraced(function* <
  U extends { readonly url: string },
>(upstreams: ReadonlyArray<U>) {
  const normalized: Array<U> = [];
  for (const upstream of upstreams) {
    normalized.push({ ...upstream, url: yield* normalizeRegistryUrl(upstream.url) });
  }

  return normalized;
});

/**
 * Resolves the credentials of normalized upstream URLs against what is stored.
 *
 * Per upstream id: the redacted form (`***@`) keeps the stored credentials, but only for the same
 * origin; a URL with its own `user:pass@` replaces them; a URL without user information removes
 * them. `stored` maps lowercased upstream ids to their stored URLs.
 */
export const resolveUpstreamCredentials = Effect.fnUntraced(function* <
  U extends { readonly id: string; readonly url: string },
>(upstreams: ReadonlyArray<U>, stored: ReadonlyMap<string, string>) {
  const resolved: Array<U & { readonly credentials: 'none' | 'kept' | 'replaced' | 'removed' }> =
    [];
  for (const upstream of upstreams) {
    const url = new URL(upstream.url);
    const storedUrl = parseUrl(stored.get(upstream.id.toLowerCase()) ?? '');
    const storedHasCredentials =
      storedUrl !== undefined && (storedUrl.username !== '' || storedUrl.password !== '');
    if (url.username === REDACTED_USERINFO && url.password === '') {
      if (!storedHasCredentials || storedUrl.origin !== url.origin) {
        return yield* new WebError({
          reason: 'invalid_input',
          message: UPSTREAM_URL_REDACTED_MESSAGE,
        });
      }

      url.username = storedUrl.username;
      url.password = storedUrl.password;
      resolved.push({ ...upstream, url: url.href, credentials: 'kept' });
    } else if (url.username !== '' || url.password !== '') {
      resolved.push({ ...upstream, url: url.href, credentials: 'replaced' });
    } else {
      resolved.push({
        ...upstream,
        url: url.href,
        credentials: storedHasCredentials ? 'removed' : 'none',
      });
    }
  }

  return resolved;
});

/**
 * Matches a trailing slash, which is optional, so a URL always ends with one.
 */
const OPTIONAL_TRAILING_SLASH_PATTERN = /\/?$/u;

/**
 * Normalizes upstream registry URLs before they are written to D1.
 */
const normalizeRegistryUrl = Effect.fnUntraced(function* (value: string) {
  const url = parseUrl(value);
  if (url === undefined) {
    return yield* new WebError({ reason: 'invalid_input', message: UPSTREAM_URL_INVALID_MESSAGE });
  }

  if (url.protocol !== 'https:') {
    return yield* new WebError({ reason: 'invalid_input', message: UPSTREAM_URL_SCHEME_MESSAGE });
  }

  if (!isPublicHostname(url.hostname)) {
    return yield* new WebError({ reason: 'invalid_input', message: UPSTREAM_URL_HOST_MESSAGE });
  }

  url.hash = '';
  url.search = '';
  return url.href.replace(OPTIONAL_TRAILING_SLASH_PATTERN, '/');
});
