import { isNonEmptyString } from '@/server/utils.server.ts';
import { Option, Predicate, Schema } from 'effect';

/**
 * Stand-in for the user information of a stored upstream URL. Browsers only ever see
 * `https://***@host/`; submitting that form unchanged keeps the stored credentials, anything else
 * replaces or removes them.
 */
export const REDACTED_USERINFO = '***';

/**
 * Matches a URL that starts with a scheme and has user information before its host.
 */
const URL_WITH_USERINFO_PATTERN = /^[a-z][a-z0-9+.-]{0,31}:\/\/[^/?#]*@/iu;

/**
 * Matches the scheme and user information at the start of a URL, so the scheme can be kept while
 * the user information is replaced.
 */
const URL_USERINFO_CAPTURE_PATTERN = /^([a-z][a-z0-9+.-]{0,31}:\/\/)[^/?#]*@/iu;

/**
 * Matches the user information of any URL inside a longer text. The scheme length is bounded to
 * prevent quadratic backtracking on long runs of scheme characters; the match runs up to the last
 * `@` before the host ends, so a password that contains an unencoded `@` is covered too.
 */
const USERINFO_IN_TEXT = /([a-z][a-z0-9+.-]{0,31}:\/\/)[^/?#\\\s]*@/giu;

/**
 * Matches a value that is cut back to its scheme and authority: the authority ends at the first
 * path, query or fragment character, which is then replaced by `/…`.
 */
const UNPARSEABLE_URL_PATH_PATTERN = /^([a-z][a-z0-9+.-]{0,31}:\/\/[^/?#\\]*)[/?#\\].*$/isu;

/**
 * Matches a value that starts with a URL scheme, so it is treated as a URL rather than as text.
 */
const ABSOLUTE_URL_PREFIX_PATTERN = /^[a-z][a-z0-9+.-]{0,31}:\/\//iu;

/**
 * Decoder for arbitrary JSON text stored in D1 columns.
 */
const decodeJsonValue = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

/**
 * Parses a URL, or returns undefined when it is not one.
 */
export function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

/**
 * Result of redacting credentials from an upstream registry URL.
 */
export type RedactedUpstreamUrl = {
  /**
   * URL with userinfo replaced by `***@` when credentials were present.
   */
  readonly url: string;

  /**
   * Whether the original URL carried credentials.
   */
  readonly hasCredentials: boolean;
};

/**
 * Shows a stored upstream URL without its user information.
 *
 * A URL that carries credentials becomes `https://***@host/path`; the flag says whether credentials
 * were present. A value that does not parse is cut back with a pattern so no `user:pass@` part can
 * leak.
 */
export function redactUpstreamUrl(value: string): RedactedUpstreamUrl {
  const url = parseUrl(value);
  if (url === undefined) {
    const hasCredentials = URL_WITH_USERINFO_PATTERN.test(value);
    return {
      url: value.replace(URL_USERINFO_CAPTURE_PATTERN, `$1${REDACTED_USERINFO}@`),
      hasCredentials,
    };
  }

  if (url.username === '' && url.password === '') {
    return { url: url.href, hasCredentials: false };
  }

  url.username = REDACTED_USERINFO;
  url.password = '';
  return { url: url.href, hasCredentials: true };
}

/**
 * Replaces the user information of every URL in a text with `***@`.
 */
function redactUserinfoInText(value: string): string {
  if (!value.includes('://') || !value.includes('@')) {
    return value;
  }

  return value.replaceAll(USERINFO_IN_TEXT, `$1${REDACTED_USERINFO}@`);
}

/**
 * Shows only the origin of a URL, followed by `/…` when it has a path.
 *
 * Some registries put an access token in the path (for example `https://npm.fury.io/<token>/`), so
 * members only ever see the host of an upstream registry; administrators see the full path to edit
 * it. User information is redacted first. A value that does not parse is cut back at the end of its
 * authority.
 */
export function hideUrlPath(value: string): string {
  const redacted = redactUserinfoInText(value);
  const url = parseUrl(redacted);
  if (url === undefined || url.host === '') {
    return redacted.replace(UNPARSEABLE_URL_PATH_PATTERN, '$1/…');
  }

  const authority = `${url.protocol}//${url.username === '' ? '' : `${url.username}@`}${url.host}`;
  return url.pathname === '/' && url.search === '' && url.hash === ''
    ? `${authority}/`
    : `${authority}/…`;
}

/**
 * Narrows a `Schema.Json` value to a readonly JSON array.
 */
function isJsonArray(value: Schema.Json): value is ReadonlyArray<Schema.Json> {
  return Array.isArray(value);
}

/**
 * Applies `redact` to every string inside a parsed JSON value.
 */
function mapJsonStrings(value: Schema.Json, redact: (text: string) => string): Schema.Json {
  if (typeof value === 'string') {
    return redact(value);
  }

  if (isJsonArray(value)) {
    return value.map((entry) => mapJsonStrings(entry, redact));
  }

  if (Schema.is(Schema.JsonObject)(value)) {
    const mapped: Record<string, Schema.Json> = {};
    for (const [key, entry] of Object.entries(value)) {
      mapped[redactUserinfoInText(key)] = mapJsonStrings(entry, redact);
    }

    return mapped;
  }

  return value;
}

/**
 * Redacts a stored audit payload for one reader, without changing the row.
 *
 * Rows written before upstream credentials were redacted on write can still hold
 * `https://user:pass@host/` URLs, so every string of every payload has its URL user information
 * replaced by `***@`. For members, the URLs of an `npm.passthrough.update` payload are cut back to
 * their origin as well (see `hideUrlPath`). A payload that is not JSON is redacted as text. The
 * stored JSON is returned as is when nothing changed.
 */
export function redactAuditPayload(
  eventType: string,
  payloadJson: string,
  viewerIsAdmin: boolean,
): string {
  const redact =
    viewerIsAdmin || eventType !== 'npm.passthrough.update'
      ? redactUserinfoInText
      : (text: string) =>
          ABSOLUTE_URL_PREFIX_PATTERN.test(text) ? hideUrlPath(text) : redactUserinfoInText(text);
  const parsed = decodeJsonValue(payloadJson);
  if (Option.isNone(parsed)) {
    return redact(payloadJson);
  }

  const redacted = JSON.stringify(mapJsonStrings(parsed.value, redact));
  return redacted === JSON.stringify(parsed.value) ? payloadJson : redacted;
}

/**
 * Extracts the repository URL or shorthand from package-level repository metadata.
 */
export function sourceRepositoryFromPackageMetadata(repositoryJson: string | null): string | null {
  if (repositoryJson === null) {
    return null;
  }

  const parsed = decodeJsonValue(repositoryJson);
  if (Option.isNone(parsed)) {
    return null;
  }

  const repository = parsed.value;
  if (isNonEmptyString(repository)) {
    const sourceRepository = repository.trim();
    return sourceRepository.length > 0 ? sourceRepository : null;
  }

  if (!Predicate.isObject(repository) || Array.isArray(repository)) {
    return null;
  }

  const url = repository.url;
  if (!isNonEmptyString(url)) {
    return null;
  }

  const sourceRepository = url.trim();
  return sourceRepository.length > 0 ? sourceRepository : null;
}

/**
 * Parses a stored upstream scope list.
 */
export function parseScopeList(json: string): Array<string> {
  const parsed = decodeJsonValue(json);
  if (Option.isNone(parsed) || !Array.isArray(parsed.value)) {
    return [];
  }

  return parsed.value.filter((scope): scope is string => typeof scope === 'string');
}
