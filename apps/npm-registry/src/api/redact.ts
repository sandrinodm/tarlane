import { requestLogFields } from '@tarlane/workers';

import { RegistryApi } from './api.ts';
import { decodedRequestPath } from './path.ts';

/**
 * Placeholder that replaces a path segment which may be a credential.
 */
const REDACTED_SEGMENT = ':token';

/**
 * Segments, compared after decoding and in lowercase, that lead to the token secret.
 */
const TOKEN_PATH_PREFIX = ['-', 'npm', 'v1', 'tokens', 'token'] as const;

/**
 * Times a path is decoded before it is checked, so a prefix that was escaped more than once is
 * recognized as well.
 */
const MAX_DECODE_PASSES = 5;

/**
 * An escaped ASCII character. The prefix has no others, and unlike `decodeURIComponent` this never
 * fails on a malformed escape elsewhere in the path.
 */
const ESCAPED_ASCII_PATTERN = /%([0-7][0-9a-f])/gi;

/**
 * Hides path segments that carry a credential.
 *
 * `DELETE /-/npm/v1/tokens/token/:token` takes the token secret itself in the path, so everything
 * after `tokens/token/` never reaches a log field. Paths that only resemble that route are redacted
 * too, because a mistyped path still carries the secret: letter case, repeated slashes, `.`
 * segments and escapes (`/%2D/npm/...`, `/tokens/%2574oken/...`) make no difference.
 */
export function redactPath(path: string): string {
  const segments = decodeAscii(path)
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.');
  const leadsToToken =
    segments.length > TOKEN_PATH_PREFIX.length &&
    TOKEN_PATH_PREFIX.every((expected, index) => segments[index]?.toLowerCase() === expected);
  return leadsToToken ? `/${TOKEN_PATH_PREFIX.join('/')}/${REDACTED_SEGMENT}` : path;
}

/**
 * Decodes escaped ASCII characters until none are left, at most {@link MAX_DECODE_PASSES} times.
 */
function decodeAscii(path: string): string {
  let decoded = path;
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass += 1) {
    const next = decoded.replaceAll(ESCAPED_ASCII_PATTERN, (_escape, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
    if (next === decoded) {
      break;
    }

    decoded = next;
  }

  return decoded;
}

/**
 * Request log fields with the credential path segments redacted.
 *
 * The path is the decoded routing path (the one the router matches), redacted.
 */
export function safeRequestLogFields(request: Request) {
  return { ...requestLogFields(request), path: redactPath(decodedRequestPath(request.url)) };
}

/**
 * The auth gate runs before routing, including for paths that will never match an endpoint. Only
 * emit templates declared by the API. Never interpolate caller-supplied path segments.
 */
const serviceRoutes = Object.values(RegistryApi.groups).flatMap((group) =>
  Object.values<{ readonly path: string }>(group.endpoints)
    .filter(({ path }) => path.startsWith('/-/') || path.startsWith('/downloads/'))
    .map(({ path }) => ({ path, parts: path.split('/') })),
);

/**
 * Keep the existing aggregate names for downloads, tags and package file reads.
 */
export function routeTemplate(path: string): string {
  const segments = path.split('/');
  const first = segments[1];
  if (first === '-' || first === 'downloads') {
    const route = serviceRoutes.find(
      ({ parts }) =>
        parts.length === segments.length &&
        parts.every((part, index) => part.startsWith(':') || part === segments[index]),
    );
    return (
      route?.path
        .replace(/:period\/.+$/u, ':period/*')
        .replace('/dist-tags/:tag', '/dist-tags/:param') ?? '/*'
    );
  }

  if (first === '_changes' || first === '') {
    return first === '' ? '/' : '/_changes';
  }

  if (segments.includes('files')) {
    return '/:escapedPackageName/:versionOrTag/files/*';
  }

  return segments.length === 2 ? '/:escapedPackageName' : '/:escapedPackageName/*';
}
