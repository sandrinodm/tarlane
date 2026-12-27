import type { JsonObject } from '@tarlane/npm';

import type { JsonRecord } from '../../runtime/json.ts';
import type { PublishDocument } from './types.ts';

import { isJsonRecord } from '../../runtime/json.ts';

/**
 * Unicode replacement character code unit left at the end of a byte-level UTF-8 cut.
 */
const REPLACEMENT_CHARACTER_CODE = 0xff_fd;

/**
 * Returns the object stored at `key` when it is a JSON object, otherwise null. Arrays, strings and
 * missing keys all return null.
 */
export function recordField(value: PublishDocument, key: string): JsonRecord | null {
  return isJsonRecord(value[key]) ? value[key] : null;
}

/**
 * Returns the string stored at `key`, or null when the key is missing or holds another type. A
 * publish document can send any JSON type, so the caller decides what a missing string means.
 */
export function stringField(value: JsonRecord | JsonObject, key: string): string | null {
  return typeof value[key] === 'string' ? value[key] : null;
}

/**
 * Returns the string stored at `key`, or null when npm omitted the field or sent another type. This
 * behaves exactly like `stringField`; the name tells the reader the field may be absent.
 */
export function optionalStringField(value: JsonRecord | JsonObject, key: string): string | null {
  return typeof value[key] === 'string' ? value[key] : null;
}

/**
 * Strips the `@scope/` prefix npm puts on scoped attachment names.
 */
export function unscopedAttachmentName(attachmentName: string, scope: string | null): string {
  return scope !== null && attachmentName.toLowerCase().startsWith(`${scope}/`)
    ? attachmentName.slice(scope.length + 1)
    : attachmentName;
}

/**
 * Truncates text to a UTF-8 byte budget without splitting a character.
 */
export function truncateUtf8(value: string | null, maxBytes: number): string | null {
  if (value === null) {
    return null;
  }

  const bytes = new TextEncoder().encode(value);
  if (bytes.byteLength <= maxBytes) {
    return value;
  }

  const decoded = new TextDecoder().decode(bytes.subarray(0, maxBytes));
  let end = decoded.length;
  while (end > 0 && decoded.charCodeAt(end - 1) === REPLACEMENT_CHARACTER_CODE) {
    end -= 1;
  }

  return end === decoded.length ? decoded : decoded.slice(0, end);
}

/**
 * Serializes a publish field as JSON text for storage. Returns null for `undefined`, which marks a
 * field the publisher left out.
 */
export function jsonStringOrNull(value: unknown): string | null {
  return value === undefined ? null : JSON.stringify(value);
}
