import type { SchemaAST } from 'effect';

import { Result, Schema, SchemaIssue } from 'effect';

/**
 * Parse options for every trusted publishing schema: unknown keys are errors.
 *
 * Effect strips unknown keys by default. Here an unexpected claim key must reject the configuration
 * instead of being ignored, so every decode in this package goes through {@link decodeStrictOption},
 * {@link decodeStrictResult} or {@link firstProblem}. (The `parseOptions` schema annotation is not
 * read by the core decoder, so strictness cannot live on the schemas themselves.)
 */
export const strictParse = {
  /**
   * Unknown keys are errors instead of being stripped.
   */
  onExcessProperty: 'error',
} as const satisfies SchemaAST.ParseOptions;

/**
 * Builds a decoder that returns `Option.some(value)` for valid input and `Option.none()` otherwise,
 * rejecting unknown keys.
 */
export const decodeStrictOption = <S extends Schema.ConstraintDecoder<unknown>>(schema: S) =>
  Schema.decodeUnknownOption(schema, strictParse);

/**
 * Builds a decoder that returns a `Result` carrying the schema error for invalid input, rejecting
 * unknown keys.
 */
export const decodeStrictResult = <S extends Schema.ConstraintDecoder<unknown>>(schema: S) =>
  Schema.decodeUnknownResult(schema, strictParse);

/**
 * Whether `input` is valid for `schema`, rejecting unknown keys.
 */
export const isStrictlyValid = (
  schema: Schema.ConstraintDecoder<unknown>,
  input: unknown,
): boolean => Result.isSuccess(decodeStrictResult(schema)(input));

/**
 * A validation problem shaped for display: where it is, and what is wrong.
 */
export type ConfigProblem = {
  /**
   * Path to the offending value, one string per segment.
   */
  path: ReadonlyArray<string>;

  /**
   * Human-readable problem text.
   */
  message: string;
};

/**
 * Formats a schema issue as Standard Schema V1 issues.
 */
const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

/**
 * First validation problem of `input` against `schema` (unknown keys are errors), or null when the
 * input is valid.
 */
export function firstProblem(
  schema: Schema.ConstraintDecoder<unknown>,
  input: unknown,
): ConfigProblem | null {
  const result = decodeStrictResult(schema)(input);
  if (Result.isSuccess(result)) {
    return null;
  }

  const [issue] = formatIssues(result.failure.issue).issues;
  if (issue === undefined) {
    return { path: [], message: result.failure.message };
  }

  return {
    path: (issue.path ?? []).map((segment) =>
      String(typeof segment === 'object' ? segment.key : segment),
    ),
    message: issue.message,
  };
}

/**
 * Message for a key that no claim schema declares.
 */
const UNRECOGNIZED_KEY_MESSAGE = 'Unrecognized key';

/**
 * RFC 9562 UUID of version 1 to 8, plus the nil and (lowercase) max UUIDs. Copied from zod 4's
 * `.uuid()` so the accepted ids do not change; Effect's `isUUID` also accepts the uppercase max
 * UUID.
 */
const UUID_PATTERN =
  /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;

/**
 * Workload grant ids (`wg_…`), migrated trusted publisher ids (`tp_…`), or UUIDs, which remain
 * accepted for existing rows and npm compatibility fixtures.
 */
export const TrustedPublisherConfigIdSchema = Schema.Union([
  Schema.String.check(Schema.isPattern(/^(?:tp|wg)_[A-Za-z0-9]{21}$/)),
  Schema.String.check(Schema.isPattern(UUID_PATTERN)),
]).annotate({ message: 'must be a trusted publisher id' });

/**
 * Message for a required key that is absent. Messages are read after the field name (`<field>:
 * required`), so they never repeat it.
 */
export const REQUIRED_MESSAGE = 'required';

/**
 * Message for a value that is present but is not a string. Shared by every string schema in this
 * file so the wording stays identical.
 */
const NOT_A_STRING_MESSAGE = 'must be a string';

/**
 * A strict struct: unknown keys fail with {@link UNRECOGNIZED_KEY_MESSAGE} (the decode must also
 * pass {@link strictParse}), and a value that is not an object fails with `notObjectMessage`.
 */
export const strictStruct = <const Fields extends Schema.Struct.Fields>(
  fields: Fields,
  notObjectMessage = 'must be an object',
) =>
  Schema.Struct(fields).annotate({
    message: notObjectMessage,
    messageUnexpectedKey: UNRECOGNIZED_KEY_MESSAGE,
  });

/**
 * A string with at least one character, with authored messages for a wrongly typed or empty value.
 */
export const nonEmptyString = () =>
  Schema.String.annotate({ message: NOT_A_STRING_MESSAGE }).check(
    Schema.isMinLength(1, { message: 'must not be empty' }),
  );

/**
 * A required {@link nonEmptyString} with an authored message for a missing value.
 */
export const requiredNonEmptyString = () =>
  nonEmptyString().pipe(Schema.annotateKey({ messageMissingKey: REQUIRED_MESSAGE }));

/**
 * An optional string with an authored message for a wrongly typed value.
 */
export const optionalString = () =>
  Schema.optional(Schema.String).annotate({ message: NOT_A_STRING_MESSAGE });

/**
 * The `type` discriminator of a configuration, with authored messages.
 */
export const typeLiteral = <const T extends string>(type: T) =>
  Schema.Literal(type)
    .annotate({ message: `must be "${type}"` })
    .pipe(Schema.annotateKey({ messageMissingKey: REQUIRED_MESSAGE }));

/**
 * The `claims` object of a configuration: a strict struct with authored messages. The web UI hides
 * the `claims` path segment, so these read on their own.
 */
export const claimsStruct = <const Fields extends Schema.Struct.Fields>(fields: Fields) =>
  strictStruct(fields, 'claims must be an object').pipe(
    Schema.annotateKey({ messageMissingKey: 'claims is required' }),
  );

/**
 * A required string that must match a pattern, with authored messages for a missing or wrongly
 * typed value and for a value that does not match.
 */
export const requiredPatternString = (pattern: RegExp, message: string) =>
  Schema.String.annotate({ message: NOT_A_STRING_MESSAGE })
    .check(Schema.isPattern(pattern, { message }))
    .pipe(Schema.annotateKey({ messageMissingKey: REQUIRED_MESSAGE }));
