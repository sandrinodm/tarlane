import { describe, expect, it } from '@effect/vitest';
import { ConfigProvider, Effect, Option } from 'effect';

import { integerOr, optionalString, parseIntegerOr, parseRequireAuth } from './config.ts';

describe('parseIntegerOr', () => {
  it.each([
    [undefined, 7, 0, 7],
    ['', 7, 0, 7],
    ['abc', 7, 0, 7],
    ['12abc', 7, 0, 12],
    ['-1', 7, 0, 7],
    ['0', 7, 0, 0],
    ['1', 7, 0, 1],
    [undefined, 7, 1, 7],
    ['', 7, 1, 7],
    ['abc', 7, 1, 7],
    ['12abc', 7, 1, 12],
    ['-1', 7, 1, 7],
    ['0', 7, 1, 7],
    ['1', 7, 1, 1],
    ['3.9', 7, 1, 3],
  ])('reads %j with fallback %d and min %d as %d', (value, fallback, min, expected) => {
    expect(parseIntegerOr(value, fallback, min)).toBe(expected);
  });
});

describe('parseRequireAuth', () => {
  it.each([
    [undefined, true],
    ['', true],
    [' FALSE ', false],
    ['0', false],
    ['no', false],
    ['off', false],
    ['true', true],
    ['flase', true],
  ])('reads %j as %s', (value, expected) => {
    expect(parseRequireAuth(value)).toBe(expected);
  });
});

describe('config readers', () => {
  const provider = ConfigProvider.fromUnknown({
    PORT: '8080',
    BAD: 'nope',
    ZERO: '0',
    NAME: 'tarlane',
  });

  it.effect('reads an integer var and falls back for missing or invalid values', () =>
    Effect.gen(function* () {
      const values = yield* Effect.all(
        [
          integerOr('PORT', 1, 1).parse(provider),
          integerOr('BAD', 1, 1).parse(provider),
          integerOr('MISSING', 1, 1).parse(provider),
          integerOr('ZERO', 5, 1).parse(provider),
          integerOr('ZERO', 5, 0).parse(provider),
        ],
        { concurrency: 1 },
      );
      expect(values).toEqual([8080, 1, 1, 5, 0]);
    }),
  );

  it.effect('reads an optional string var', () =>
    Effect.gen(function* () {
      const [present, missing] = yield* Effect.all(
        [optionalString('NAME').parse(provider), optionalString('MISSING').parse(provider)],
        { concurrency: 1 },
      );
      expect(present).toEqual(Option.some('tarlane'));
      expect(missing).toEqual(Option.none());
    }),
  );
});
