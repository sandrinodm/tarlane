import { describe, expect, it } from 'vitest';

import {
  asJsonRecord,
  isJsonRecord,
  parseJsonArray,
  parseJsonRecord,
  parseJsonValue,
} from './json.ts';

describe('lenient JSON helpers', () => {
  it('parses well-formed JSON and nothing else', () => {
    expect(parseJsonValue('{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonValue('[1,2]')).toEqual([1, 2]);
    expect(parseJsonValue('null')).toBeNull();
    expect(parseJsonValue('{broken')).toBeUndefined();
    expect(parseJsonValue('')).toBeUndefined();
    expect(parseJsonValue(null)).toBeUndefined();
    expect(parseJsonValue(undefined)).toBeUndefined();
  });

  it('accepts objects only as records', () => {
    expect(parseJsonRecord('{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonRecord('[]')).toBeNull();
    expect(parseJsonRecord('"text"')).toBeNull();
    expect(parseJsonRecord('null')).toBeNull();
    expect(parseJsonRecord('nope')).toBeNull();
    expect(parseJsonRecord(null)).toBeNull();
    expect(isJsonRecord([])).toBe(false);
    expect(isJsonRecord(null)).toBe(false);
    expect(isJsonRecord({})).toBe(true);
  });

  it('turns anything that is not an array into an empty array', () => {
    expect(parseJsonArray('["a",1]')).toEqual(['a', 1]);
    expect(parseJsonArray('{"a":1}')).toEqual([]);
    expect(parseJsonArray('nope')).toEqual([]);
    expect(parseJsonArray(null)).toEqual([]);
  });

  it('returns an empty record for non-records', () => {
    const record = { a: 1 };
    expect(asJsonRecord(record)).toBe(record);
    expect(asJsonRecord([])).toEqual({});
    expect(asJsonRecord('x')).toEqual({});
    expect(asJsonRecord(undefined)).toEqual({});
  });
});
