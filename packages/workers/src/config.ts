import { Config, Option } from 'effect';

/**
 * Reads an optional string var.
 */
export function optionalString(name: string): Config.Config<Option.Option<string>> {
  return Config.String(name).pipe(Config.option);
}

/**
 * Parses an integer var with a fallback for missing or invalid values.
 *
 * `min` is the smallest accepted value: `0` accepts non-negative integers and `1` accepts positive
 * ones. The value is read with `parseInt`, so trailing garbage such as `12abc` is accepted as
 * `12`.
 */
export function parseIntegerOr(value: string | undefined, fallback: number, min: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

/**
 * Config for an integer var that falls back instead of failing.
 *
 * Worker vars are plain strings, so an invalid value is not a startup error; it simply uses
 * `fallback`.
 */
export function integerOr(name: string, fallback: number, min: number): Config.Config<number> {
  return optionalString(name).pipe(
    Config.map((value) => parseIntegerOr(Option.getOrUndefined(value), fallback, min)),
  );
}

/**
 * Parses an auth toggle that fails closed.
 *
 * Only `0`, `false`, `no` and `off` (trimmed, case-insensitive) turn it off; anything else,
 * including a typo or a missing value, keeps it on.
 */
export function parseRequireAuth(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return (
    normalized !== '0' && normalized !== 'false' && normalized !== 'no' && normalized !== 'off'
  );
}
