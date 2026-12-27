import { Schema } from 'effect';

import type { Observed, Recording } from './parity.ts';

/**
 * Characters shown before the first difference of two bodies.
 */
const CONTEXT_CHARS_BEFORE_DIFFERENCE = 60;

/**
 * Characters shown after the first difference of two bodies.
 */
const CONTEXT_CHARS_AFTER_DIFFERENCE = 120;

/**
 * Schema validating recorded parity responses loaded from JSON fixture files.
 */
const RecordedResponseSchema = Schema.Struct({
  /**
   * HTTP status recorded for the response.
   */
  status: Schema.Number,

  /**
   * Sorted response header tuples.
   */
  headers: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),

  /**
   * Recorded text or base64 response body.
   */
  body: Schema.String,

  /**
   * Whether the recorded body is base64-encoded binary data.
   */
  binary: Schema.Boolean,

  /**
   * Number of `waitUntil` calls observed during the request.
   */
  waitUntilCalls: Schema.Number,

  /**
   * Optional SHA-256 digest for large bodies omitted from inline text.
   */
  bodyDigest: Schema.optionalKey(Schema.String),

  /**
   * Optional byte length for large bodies kept only as a digest.
   */
  bodyBytes: Schema.optionalKey(Schema.Number),
});

/**
 * Schema validating a parity recording fixture file.
 */
const RecordingSchema = Schema.Struct({
  /**
   * Distinct recorded response templates indexed by test steps.
   */
  templates: Schema.Array(RecordedResponseSchema),

  /**
   * Per-test sequence of request label and template index pairs.
   */
  tests: Schema.Record(Schema.String, Schema.Array(Schema.Tuple([Schema.String, Schema.Number]))),
});

/**
 * Decoder for parity recording JSON fixtures.
 */
const decodeRecordingRaw = Schema.decodeUnknownSync(RecordingSchema);

/**
 * Decodes a parity recording JSON fixture into the mutable {@link Recording} contract.
 */
export function decodeRecording(input: unknown): Recording {
  const decoded = decodeRecordingRaw(input);
  return {
    templates: decoded.templates.map((template) => ({
      ...template,
      headers: template.headers.map(([name, value]): [string, string] => [name, value]),
    })),
    tests: Object.fromEntries(
      Object.entries(decoded.tests).map(([name, steps]) => [
        name,
        steps.map(([label, index]): [string, number] => [label, index]),
      ]),
    ),
  };
}

/**
 * SHA-256 of a string, as lowercase hex.
 */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Encodes bytes as base64.
 */
export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary);
}

/**
 * Lists the headers whose values differ, skipping the accepted differences.
 */
export function headerDifferences(
  expected: Array<[string, string]>,
  actual: Array<[string, string]>,
  acceptedHeaderDifferences: ReadonlyMap<string, string>,
): Array<string> {
  const found: Array<string> = [];
  const names = new Set([...expected.map(([name]) => name), ...actual.map(([name]) => name)]);
  for (const name of names) {
    if (acceptedHeaderDifferences.has(name)) {
      continue;
    }

    const left = expected.flatMap(([key, value]) => (key === name ? [value] : []));
    const right = actual.flatMap(([key, value]) => (key === name ? [value] : []));
    if (left.join('\n') !== right.join('\n')) {
      found.push(
        `header ${name}: expected ${JSON.stringify(left)}, actual ${JSON.stringify(right)}`,
      );
    }
  }

  return found;
}

/**
 * Describes how the bodies differ, comparing digests for large bodies and text otherwise.
 */
export function bodyDifferences(expected: Observed, actual: Observed): Array<string> {
  if (expected.bodyDigest !== actual.bodyDigest || expected.bodyBytes !== actual.bodyBytes) {
    return [
      `body digest: expected ${expected.bodyDigest} (${expected.bodyBytes} bytes), ` +
        `actual ${actual.bodyDigest} (${actual.bodyBytes} bytes)`,
    ];
  }

  if (expected.body !== actual.body) {
    return [`body: ${firstBodyDifference(expected.body, actual.body)}`];
  }

  return [];
}

/**
 * Shows where two bodies first differ, with some context on both sides.
 */
function firstBodyDifference(left: string, right: string): string {
  let index = 0;
  while (index < left.length && index < right.length && left[index] === right[index]) {
    index += 1;
  }

  /**
   * The text around the first difference.
   */
  const window = (text: string) =>
    JSON.stringify(
      text.slice(
        Math.max(0, index - CONTEXT_CHARS_BEFORE_DIFFERENCE),
        index + CONTEXT_CHARS_AFTER_DIFFERENCE,
      ),
    );
  return (
    `differ at ${index} (expected ${left.length} chars, actual ${right.length} chars): ` +
    `expected ${window(left)}, actual ${window(right)}`
  );
}
