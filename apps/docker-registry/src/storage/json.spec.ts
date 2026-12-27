import { Schema } from 'effect';
import { describe, expect, it } from 'vitest';

import { parseJsonArrayEntries, parseJsonObject, parseJsonStringArray } from './json.ts';

const isNamed = (entry: unknown): entry is { name: string } =>
  Schema.is(Schema.Struct({ name: Schema.String }))(entry);

describe('stored JSON readers', () => {
  it('keeps only the valid entries of an array', () => {
    expect(
      parseJsonArrayEntries(
        '[{"name":"a"},{"name":1},"x",null,{"name":"b","extra":true}]',
        isNamed,
      ),
    ).toEqual([{ name: 'a' }, { name: 'b', extra: true }]);
  });

  it.each(['', 'not json', '{"name":"a"}', '"a"', 'null', '7'])(
    'treats %j as no entries',
    (value) => {
      expect(parseJsonArrayEntries(value, isNamed)).toEqual([]);
    },
  );

  it('reads an array of strings and fails closed on anything else', () => {
    expect(parseJsonStringArray('[]')).toEqual([]);
    expect(parseJsonStringArray('["10.0.0.0/8","::1"]')).toEqual(['10.0.0.0/8', '::1']);

    for (const value of [
      '',
      'not json',
      '{}',
      'null',
      '"10.0.0.0/8"',
      '["10.0.0.0/8",1]',
      '[["a"]]',
      '[null]',
    ]) {
      expect(parseJsonStringArray(value)).toBeNull();
    }
  });

  it('reads an object and treats everything else as empty', () => {
    expect(parseJsonObject('{"a":1}')).toEqual({ a: 1 });

    for (const value of ['', 'not json', '"a"', 'null', '7', 'true']) {
      expect(parseJsonObject(value)).toEqual({});
    }
  });
});
