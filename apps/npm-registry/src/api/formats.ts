import { Schema } from 'effect';

/**
 * A string holding an ISO 8601 date-time, documented as `format: date-time`.
 */
export const DateTimeString = Schema.String.check(
  Schema.makeFilter((value: string) => !Number.isNaN(Date.parse(value)), {
    expected: 'an ISO 8601 date-time',
    toJsonSchema: () => ({ format: 'date-time' }),
  }),
);

/**
 * A string holding an absolute URI, documented as `format: uri`.
 */
export const UriString = Schema.String.check(
  Schema.makeFilter((value: string) => URL.canParse(value), {
    expected: 'an absolute URI',
    toJsonSchema: () => ({ format: 'uri' }),
  }),
);
