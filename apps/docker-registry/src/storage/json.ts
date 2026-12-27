import { Option, Schema } from 'effect';

/**
 * Decodes a JSON string into an unknown value, or `None` when it is not JSON.
 */
const decodeJsonText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/**
 * Decodes a JSON string holding a JSON object, or `None` for anything else.
 */
const decodeJsonObject = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));

/**
 * Decodes a JSON string holding an array of strings, or `None` for anything else.
 */
const decodeStringArray = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

/**
 * Reads a JSON column that holds an array and keeps the entries `isEntry` accepts.
 *
 * Lenient on purpose: malformed JSON, a value that is not an array, and entries of the wrong shape
 * are dropped instead of failing the request, so one bad stored entry cannot take the rest of the
 * row with it.
 */
export function parseJsonArrayEntries<T>(
  value: string,
  isEntry: (entry: unknown) => entry is T,
): Array<T> {
  const parsed = decodeJsonText(value);
  return Option.isSome(parsed) && Array.isArray(parsed.value) ? parsed.value.filter(isEntry) : [];
}

/**
 * Reads a JSON column that must be an array of strings.
 *
 * Fail-closed counterpart of {@link parseJsonArrayEntries}: anything else, including an array with a
 * non-string entry, is `null`, so the caller can deny instead of guessing.
 */
export function parseJsonStringArray(value: string): Array<string> | null {
  const parsed = decodeStringArray(value);
  return Option.isSome(parsed) ? [...parsed.value] : null;
}

/**
 * Reads a JSON column that holds an object; malformed JSON and non-object values are an empty
 * object.
 */
export function parseJsonObject(value: string): Schema.JsonObject {
  const parsed = decodeJsonObject(value);
  return Option.isSome(parsed) ? parsed.value : {};
}
