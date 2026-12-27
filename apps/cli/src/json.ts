import { Effect, Schema } from 'effect';

import type { OperatorErrorReason } from './errors.ts';

import { CliOperatorError } from './errors.ts';

/**
 * Schema codec converting arbitrary unknown values to compact JSON text.
 */
const UnknownJsonString = Schema.fromJsonString(Schema.Unknown);

/**
 * Schema codec converting arbitrary unknown values to pretty-printed JSON text.
 */
const PrettyJsonString = Schema.fromJsonString(Schema.Unknown, { space: 2 });

/**
 * Encodes a value to a compact JSON string via Effect Schema.
 */
export function encodeJsonCompact(value: unknown): Effect.Effect<string, CliOperatorError> {
  return Schema.encodeEffect(UnknownJsonString)(value).pipe(
    Effect.mapError(
      () =>
        new CliOperatorError({
          reason: 'state_error',
          message: 'Failed to serialize structured payload to JSON.',
        }),
    ),
  );
}

/**
 * Encodes a value to a pretty-printed JSON string via Effect Schema.
 */
export function encodeJsonPretty(value: unknown): Effect.Effect<string, CliOperatorError> {
  return Schema.encodeEffect(PrettyJsonString)(value).pipe(
    Effect.mapError(
      () =>
        new CliOperatorError({
          reason: 'state_error',
          message: 'Failed to serialize structured output to JSON.',
        }),
    ),
  );
}

/**
 * Options for decoding a JSON text payload with a Schema codec.
 */
interface DecodeJsonOptions<S extends Schema.Decoder<unknown>> {
  /**
   * Target Effect Schema decoder.
   */
  readonly schema: S;

  /**
   * Raw UTF-8 JSON text.
   */
  readonly raw: string;

  /**
   * Operator error reason emitted on decode failure.
   */
  readonly reason: OperatorErrorReason;

  /**
   * Human-readable error message emitted on decode failure.
   */
  readonly errorMessage: string;

  /**
   * When `true`, rejects unknown excess properties.
   */
  readonly strict?: boolean | undefined;
}

/**
 * Decodes a JSON string into a Schema-validated value without raw `JSON.parse`.
 */
export function decodeJsonWithSchema<S extends Schema.Decoder<unknown>>(
  options: DecodeJsonOptions<S>,
): Effect.Effect<S['Type'], CliOperatorError> {
  const codec = Schema.fromJsonString(options.schema);
  const effect = options.strict
    ? Schema.decodeEffect(codec)(options.raw, { onExcessProperty: 'error' })
    : Schema.decodeEffect(codec)(options.raw);
  return effect.pipe(
    Effect.mapError(
      () =>
        new CliOperatorError({
          reason: options.reason,
          message: options.errorMessage,
        }),
    ),
  );
}
