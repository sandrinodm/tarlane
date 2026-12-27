import { Option, Schema } from 'effect';

import type { JsonRecord } from '../runtime/json.ts';

import { isJsonRecord } from '../runtime/json.ts';

/**
 * Maximum JSON nesting depth accepted from upstream metadata documents.
 */
const MAX_UPSTREAM_JSON_DEPTH = 64;

/**
 * Maximum JSON container (object and array) count accepted from upstream metadata documents.
 */
const MAX_UPSTREAM_JSON_CONTAINERS = 200_000;

/**
 * Maximum JSON value count accepted from upstream metadata documents.
 */
const MAX_UPSTREAM_JSON_VALUES = 1_000_000;

/**
 * Parses JSON text into `unknown` without running `Schema.Json`'s WeakMap tree validator.
 */
const decodeRawJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/**
 * Structural limits enforced on raw JSON text before parsing.
 */
export type JsonStructuralBounds = {
  /**
   * Maximum allowed nesting depth of objects and arrays.
   */
  readonly maxDepth: number;

  /**
   * Maximum allowed total number of objects and arrays.
   */
  readonly maxContainers: number;

  /**
   * Maximum allowed total number of JSON values (containers, strings, and primitives).
   */
  readonly maxValues: number;
};

/**
 * Mutable scanner state walked across one JSON string by {@link isWithinJsonBounds}.
 */
type JsonScanState = {
  /**
   * Current object/array nesting depth.
   */
  depth: number;

  /**
   * Total objects and arrays opened so far.
   */
  containers: number;

  /**
   * Total JSON values (containers, strings, and primitives) observed so far.
   */
  values: number;

  /**
   * Whether the scanner is currently inside a double-quoted JSON string.
   */
  inString: boolean;

  /**
   * Whether the previous character inside a string was a backslash escape.
   */
  escaped: boolean;

  /**
   * Whether the scanner is currently inside a JSON primitive literal (number, boolean, or null).
   */
  inPrimitive: boolean;
};

/**
 * Whether a UTF-16 code unit is JSON whitespace or a structural separator (`,` or `:`).
 */
function isJsonSeparator(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x2c ||
    code === 0x3a
  );
}

/**
 * Advances the JSON structural scanner by one non-string code unit, returning false when any bound
 * is exceeded.
 */
function stepNonStringCode(
  state: JsonScanState,
  code: number,
  limits: JsonStructuralBounds,
): boolean {
  if (code === 0x22) {
    state.inString = true;
    state.inPrimitive = false;
    state.values += 1;
    return state.values <= limits.maxValues;
  }

  if (code === 0x7b || code === 0x5b) {
    state.inPrimitive = false;
    state.depth += 1;
    state.containers += 1;
    state.values += 1;
    return (
      state.depth <= limits.maxDepth &&
      state.containers <= limits.maxContainers &&
      state.values <= limits.maxValues
    );
  }

  if (code === 0x7d || code === 0x5d) {
    state.inPrimitive = false;
    state.depth -= 1;
    return state.depth >= 0;
  }

  if (isJsonSeparator(code)) {
    state.inPrimitive = false;
    return true;
  }

  if (!state.inPrimitive) {
    state.inPrimitive = true;
    state.values += 1;
    return state.values <= limits.maxValues;
  }

  return true;
}

/**
 * Checks in one allocation-free linear scan that raw JSON text stays within nesting-depth,
 * container-count, and value-count bounds before `JSON.parse` allocates any JS objects or arrays.
 */
export function isWithinJsonBounds(text: string, limits: JsonStructuralBounds): boolean {
  const state: JsonScanState = {
    depth: 0,
    containers: 0,
    values: 0,
    inString: false,
    escaped: false,
    inPrimitive: false,
  };
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (state.inString) {
      if (state.escaped) {
        state.escaped = false;
      } else if (code === 0x5c) {
        state.escaped = true;
      } else if (code === 0x22) {
        state.inString = false;
      }

      continue;
    }

    if (!stepNonStringCode(state, code, limits)) {
      return false;
    }
  }

  return !state.inString && state.depth === 0;
}

/**
 * Parses an upstream JSON object body within strict nesting and node-count bounds without running
 * `Schema.Json`'s WeakMap tree pass, or returns null for missing, oversized, deeply nested,
 * invalid, or non-object JSON.
 */
export function parseJsonObject(
  text: string | null,
  limits: JsonStructuralBounds = {
    maxDepth: MAX_UPSTREAM_JSON_DEPTH,
    maxContainers: MAX_UPSTREAM_JSON_CONTAINERS,
    maxValues: MAX_UPSTREAM_JSON_VALUES,
  },
): JsonRecord | null {
  if (text === null || !isWithinJsonBounds(text, limits)) {
    return null;
  }

  const decoded = decodeRawJson(text);
  if (Option.isNone(decoded) || !isJsonRecord(decoded.value)) {
    return null;
  }

  return decoded.value;
}
