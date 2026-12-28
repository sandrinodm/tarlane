import { Schema } from 'effect';
import { describe, expect, it } from 'vite-plus/test';

import { maxLengthCheck, splitList } from './form-schemas.ts';

type Schemaish = Schema.ConstraintDecoder<unknown>;
type Row = readonly [input: unknown, message: string | undefined];

/**
 * Validates through the Standard Schema surface form validators consume, and returns every issue
 * message.
 */
function issues(schema: Schemaish, input: unknown): Array<string> {
  const result = Schema.toStandardSchemaV1(schema)['~standard'].validate(input);
  if (result instanceof Promise) {
    throw new TypeError('expected a synchronous result');
  }

  return (result.issues ?? []).map((issue) => issue.message);
}

/**
 * Runs a table of inputs against `schema` and returns actual vs expected issue lists so each test
 * calls `expect(...)` directly.
 */
function checkTable(schema: Schemaish, rows: ReadonlyArray<Row>) {
  return {
    actual: rows.map(([input]) => ({ input, issues: issues(schema, input) })),
    expected: rows.map(([input, message]) => ({
      input,
      issues: message === undefined ? [] : [message],
    })),
  };
}

describe('maxLengthCheck', () => {
  it('rejects text over the limit with the shared message', () => {
    const message = 'Display name must be at most 5 characters.';
    const { actual, expected } = checkTable(
      Schema.String.check(maxLengthCheck('Display name', 5)),
      [
        ['', undefined],
        ['12345', undefined],
        ['123456', message],
      ],
    );
    expect(actual).toEqual(expected);
  });

  it('can be added to any string schema', () => {
    const { actual, expected } = checkTable(Schema.Trim.check(maxLengthCheck('Name', 3)), [
      ['  abc  ', undefined],
      ['abcd', 'Name must be at most 3 characters.'],
    ]);
    expect(actual).toEqual(expected);
  });
});

describe('splitList', () => {
  it('splits on commas and whitespace and drops empty items', () => {
    expect(splitList('a, b  c,,d\n')).toEqual(['a', 'b', 'c', 'd']);
    expect(splitList('   ')).toEqual([]);
  });
});
