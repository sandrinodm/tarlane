import { Option, Schema, SchemaTransformation } from 'effect';

/**
 * Digit strings of any length.
 */
const DIGITS_ONLY_PATTERN = /^\d+$/;

/**
 * Decimal digits read as an integer: signs, decimals, exponents, blanks and hex are rejected.
 * `maxDigits` caps the length of the digit string. A number too large to be exact is rejected.
 */
export const digitsInteger = (maxDigits?: number) =>
  Schema.String.check(
    Schema.isPattern(
      maxDigits === undefined ? DIGITS_ONLY_PATTERN : new RegExp(`^\\d{1,${maxDigits}}$`),
    ),
  ).pipe(
    Schema.decodeTo(
      Schema.Number.check(Schema.isInt()),
      SchemaTransformation.transform({
        decode: (digits) => Number.parseInt(digits, 10),
        encode: String,
      }),
    ),
  );

/**
 * Digits of any length read as an integer (used by search, which then bounds it).
 */
export const QueryInteger = digitsInteger();

/**
 * Reads a numeric query parameter, or `fallback` when it is absent or not plain digits.
 */
export function queryInteger(
  value: string | null | undefined,
  fallback: number,
  schema: ReturnType<typeof digitsInteger> = QueryInteger,
): number {
  return value === null || value === undefined
    ? fallback
    : Option.getOrElse(Schema.decodeOption(schema)(value), () => fallback);
}

/**
 * Reads a numeric query parameter strictly: `fallback` when it is absent or empty, `null` when it
 * is present but not plain digits.
 */
export function strictQueryInteger(
  value: string | null | undefined,
  fallback: number,
): number | null {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }

  return Option.getOrNull(Schema.decodeOption(QueryInteger)(value));
}
