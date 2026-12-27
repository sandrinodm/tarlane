/**
 * Matches a scoped package name in a route that starts with the name, such as `/@scope/pkg/`.
 */
const SCOPED_NAME_PATH_PATTERN = /^\/(?:@|%40)([^/%]+)\/(?=[^/])/i;

/**
 * Matches a scoped package name in the `/-/package/` and `/-/stage/package/` routes.
 */
const SCOPED_PACKAGE_ROUTE_PATTERN = /^\/-\/(package|stage\/package)\/(?:@|%40)([^/%]+)\/(?=[^/])/i;

/**
 * Matches a percent sign that is not the start of a valid two-digit escape.
 */
const MALFORMED_PERCENT_PATTERN = /%(?![0-9a-fA-F]{2})/g;

/**
 * Matches an encoded percent sign, which must not be decoded a second time.
 */
const ENCODED_PERCENT_PATTERN = /%25/g;

/**
 * Length of `://` plus the first character of the host. The path starts at the first slash after
 * that.
 */
const PATH_SEARCH_OFFSET = 4;

/**
 * Segments before a file path: `<package>/<version>/files`.
 */
const FILE_ROUTE_HEAD_LENGTH = 3;

/**
 * Routes slash-form scoped names (`/@scope/pkg/...`) like encoded ones.
 *
 * Npm itself sends `@scope%2Fpkg`, but other clients and lockfiles that point at npmjs-style
 * tarball URLs request `/@scope/pkg/-/pkg-1.0.0.tgz`; joining the scope and name into one segment
 * lets both forms hit the same routes.
 */
export function encodeScopedPackagePath(path: string): string {
  return path
    .replace(SCOPED_NAME_PATH_PATTERN, '/@$1%2F')
    .replace(SCOPED_PACKAGE_ROUTE_PATTERN, '/-/$1/@$2%2F');
}

/**
 * The request path the way the registry matches it: the raw pathname with percent-escapes decoded
 * except the reserved characters `decodeURI` keeps.
 *
 * `%25` is protected from double decoding, and a path with a malformed escape is returned
 * undecoded. The rule matches Hono's `getPath`, and the registry keeps it so exemptions and routes
 * are decided on the same string.
 */
export function decodedRequestPath(url: string): string {
  const start = url.indexOf('/', url.indexOf(':') + PATH_SEARCH_OFFSET);
  let index = start;
  for (; index < url.length; index++) {
    const char = url.charAt(index);
    if (char === '%') {
      const path = url.slice(start, pathEndIndex(url, index));
      return tryDecodeUri(
        path.includes('%25') ? path.replaceAll(ENCODED_PERCENT_PATTERN, '%2525') : path,
      );
    }

    if (char === '?' || char === '#') {
      break;
    }
  }

  return url.slice(start, index);
}

/**
 * Index where the path ends: the first `?` or `#` after the given position, or undefined when the
 * URL has neither.
 */
function pathEndIndex(url: string, from: number): number | undefined {
  const query = url.indexOf('?', from);
  const hash = url.indexOf('#', from);
  if (query === -1) {
    return hash === -1 ? undefined : hash;
  }

  if (hash === -1) {
    return query;
  }

  return Math.min(query, hash);
}

/**
 * Where a request goes in the router: the path to match and the query string.
 */
export type RoutingTarget = {
  /**
   * Path as the registry treats it, after decoding and the scoped-name join. Auth exemptions are
   * decided on this string.
   */
  readonly path: string;

  /**
   * Path and query as handed to the router, with characters the router would otherwise reinterpret
   * kept as escapes.
   */
  readonly routerUrl: string;

  /**
   * Whether the path has an empty segment (`//`, a trailing slash), which the registry has never
   * matched to a parameter. The router would, so the edge answers these as unmatched itself.
   */
  readonly hasEmptySegment: boolean;
};

/**
 * Computes the routing target of a request URL.
 *
 * The router cuts a path at `;` and rejects malformed escapes, while the registry has always
 * treated both as ordinary characters. Escaping `;` and every `%` that does not start a valid
 * escape gives the router the path the registry has always matched, and repeated query keys
 * collapse to the first value because that is the only one the registry has ever read.
 */
export function routingTarget(url: string): RoutingTarget {
  const path = encodeScopedPackagePath(decodedRequestPath(url));
  const routerPath = path.replaceAll(MALFORMED_PERCENT_PATTERN, '%25').replaceAll(';', '%3B');
  return {
    path,
    routerUrl: `${routerPath}${firstValueQuery(url)}`,
    hasEmptySegment: hasEmptySegment(path),
  };
}

/**
 * Whether a path has an empty segment where a route could take a parameter.
 *
 * File paths under `/<package>/<version>/files/` may contain empty segments: the file route takes
 * the whole tail as a file path.
 */
function hasEmptySegment(path: string): boolean {
  const segments = path.split('/').slice(1);
  const fileHead = segments.slice(0, FILE_ROUTE_HEAD_LENGTH);
  const fileTail = segments.length > FILE_ROUTE_HEAD_LENGTH && segments[2] === 'files';
  return (fileTail ? fileHead : segments).includes('');
}

/**
 * Query string of a URL (with its `?`), keeping only the first value of each key.
 */
function firstValueQuery(url: string): string {
  const queryStart = url.indexOf('?');
  if (queryStart === -1) {
    return '';
  }

  const hash = url.indexOf('#', queryStart);
  const raw = url.slice(queryStart + 1, hash === -1 ? undefined : hash);
  if (raw === '') {
    return '';
  }

  const seen = new Set<string>();
  const kept: Array<string> = [];
  for (const pair of raw.split('&')) {
    const separator = pair.indexOf('=');
    const key = safeDecode(
      (separator === -1 ? pair : pair.slice(0, separator)).replaceAll('+', ' '),
    );
    if (!seen.has(key)) {
      seen.add(key);
      kept.push(pair);
    }
  }

  return kept.length === 0 ? '' : `?${kept.join('&')}`;
}

/**
 * Decodes a URI path, returning it unchanged when it holds a malformed escape.
 */
function tryDecodeUri(path: string): string {
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}

/**
 * Decodes a URI component, returning it unchanged when it holds a malformed escape.
 */
function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
