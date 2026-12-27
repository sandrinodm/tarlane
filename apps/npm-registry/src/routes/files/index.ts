import { decodePackageSegment } from '@tarlane/npm';
import { Effect } from 'effect';

import { authorizePackageRead } from '../../auth/package-read.ts';
import { jsonResponse } from '../../http/responses.ts';
import { fileContentType, listVersionFiles, readVersionFile } from '../../packages/files.ts';
import { RegistryConfig } from '../../runtime/config.ts';
import { RegistryError } from '../../runtime/errors.ts';

/**
 * Message for a path that is empty, malformed or not in the version.
 */
const FILE_NOT_FOUND_MESSAGE = 'file not found';

/**
 * Characters dropped from the ASCII fallback file name.
 */
const FALLBACK_DROPPED_CHARACTERS = /["\\]/g;

/**
 * Characters outside printable ASCII, replaced by `_` in the fallback file name.
 */
const FALLBACK_UNSAFE_CHARACTERS = /[^\u0020-\u007e]/g;

/**
 * Double quotes, which cannot appear in a quoted `filename` parameter.
 */
const QUOTE_CHARACTERS = /"/g;

/**
 * Characters that `encodeURIComponent` leaves unescaped but RFC 5987 does not allow.
 */
const RFC5987_EXTRA_ENCODED_CHARACTERS = /['()*]/g;

/**
 * In hide mode, answers nonexistent packages with the same 404 reason as unreadable private
 * packages so file routes never reveal private package existence.
 */
const hideMissingPackage = Effect.fnUntraced(function* (visibility: 'public' | 'private' | null) {
  if (visibility !== null) {
    return undefined;
  }

  const { privateNotFoundMode } = yield* RegistryConfig;
  if (privateNotFoundMode === 'hide') {
    return yield* RegistryError.notFound('not found');
  }

  return undefined;
});

/**
 * Handles the file listing.
 */
const handleList = Effect.fn('Files.handleList')(function* (
  escapedPackageName: string,
  versionOrTag: string,
) {
  const auth = yield* authorizePackageRead(escapedPackageName);
  yield* hideMissingPackage(auth.visibility);
  const files = yield* listVersionFiles(auth.packageName, decodePackageSegment(versionOrTag) ?? '');
  return jsonResponse(
    {
      name: auth.packageName.name,
      version: files.version,
      files: files.entries.map(({ path, type, size, mode }) => ({ path, type, size, mode })),
    },
    { headers: fileHeaders('application/json; charset=utf-8', files.exact) },
  );
});

/**
 * Handles one file read.
 */
const handleFile = Effect.fn('Files.handleFile')(function* (
  escapedPackageName: string,
  versionOrTag: string,
  pathSegment: string,
) {
  const auth = yield* authorizePackageRead(escapedPackageName);
  yield* hideMissingPackage(auth.visibility);
  const path = decodePackageSegment(pathSegment);
  if (path === null || path.length === 0) {
    return yield* RegistryError.notFound(FILE_NOT_FOUND_MESSAGE);
  }

  const file = yield* readVersionFile(
    auth.packageName,
    decodePackageSegment(versionOrTag) ?? '',
    path,
  );
  if (file.content === null) {
    return yield* RegistryError.notFound(FILE_NOT_FOUND_MESSAGE);
  }

  const headers = fileHeaders(fileContentType(path), file.exact);
  headers.set('Content-Disposition', inlineDisposition(path.split('/').at(-1) ?? 'file'));
  return new Response(file.content, { status: 200, headers });
});

/**
 * Builds an inline `Content-Disposition` for any file name.
 *
 * Header values must be byte strings, so the plain `filename` is an ASCII fallback (everything else
 * becomes `_`, quotes and backslashes are dropped) and the real name follows as an RFC 5987
 * `filename*` when it differs.
 */
export function inlineDisposition(name: string): string {
  const fallback = name
    .replaceAll(FALLBACK_DROPPED_CHARACTERS, '')
    .replaceAll(FALLBACK_UNSAFE_CHARACTERS, '_');
  const header = `inline; filename="${fallback}"`;
  const plain = name.replaceAll(QUOTE_CHARACTERS, '');
  return plain === fallback ? header : `${header}; filename*=UTF-8''${encodeRfc5987(name)}`;
}

/**
 * Percent-encodes a value for RFC 5987 `ext-value`, leaving only `attr-char`.
 */
function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replaceAll(
    RFC5987_EXTRA_ENCODED_CHARACTERS,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * Response headers for browsed content: private caching, immutable for exact versions, and no
 * content sniffing or scripting on this origin.
 */
function fileHeaders(contentType: string, immutable: boolean): Headers {
  return new Headers({
    'Content-Type': contentType,
    'Cache-Control': immutable
      ? 'private, max-age=31536000, immutable'
      : 'private, max-age=0, must-revalidate',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Authorization',
  });
}

export { handleFile, handleList as handleListFiles };
