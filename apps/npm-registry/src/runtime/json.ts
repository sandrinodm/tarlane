import { Predicate, Schema } from 'effect';

/**
 * Plain JSON object record type. Defined as a type alias rather than using `Schema.JsonObject`
 * directly so spreading a record does not trigger class-instance spread checks.
 */
export type JsonRecord = { readonly [key: string]: Schema.Json };

/**
 * Decodes JSON text into a JSON value, or fails.
 */
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

/**
 * Guard matching JSON object values.
 */
const isSchemaJsonObject = Schema.is(Schema.JsonObject);

/**
 * Guard matching JSON array values.
 */
const isSchemaJsonArray = Schema.is(Schema.Array(Schema.Json));

/**
 * Parses JSON text leniently: undefined for missing text and for malformed JSON.
 *
 * Use it for stored and upstream JSON, which the registry reads without trusting its shape; request
 * bodies are decoded with a `Schema` instead.
 */
export function parseJsonValue(text: string | null | undefined): Schema.Json | undefined {
  if (text === null || text === undefined) {
    return undefined;
  }

  const decoded = decodeJson(text);
  return decoded._tag === 'Some' ? decoded.value : undefined;
}

/**
 * Whether a value is a JSON object: not null and not an array.
 */
export function isJsonRecord(value: unknown): value is JsonRecord {
  return Predicate.isObject(value);
}

/**
 * Parses JSON text into an object, or null when the text is missing, malformed or holds anything
 * but an object.
 */
export function parseJsonRecord(text: string | null | undefined): JsonRecord | null {
  const value = parseJsonValue(text);
  return isSchemaJsonObject(value) ? value : null;
}

/**
 * Parses JSON text into an array, or an empty array when the text is missing, malformed or holds
 * anything but an array.
 */
export function parseJsonArray(text: string | null | undefined): Schema.JsonArray {
  const value = parseJsonValue(text);
  return isSchemaJsonArray(value) ? value : [];
}

/**
 * Returns the value itself when it is a JSON object and an empty object otherwise.
 */
export function asJsonRecord(value: unknown): JsonRecord {
  return isJsonRecord(value) ? value : {};
}
