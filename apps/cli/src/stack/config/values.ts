import { Config, ConfigProvider, Option } from 'effect';

/**
 * Longest email address accepted, in characters.
 */
const MAX_EMAIL_LENGTH = 320;

/**
 * Matches an email address with no spaces, one `@` and a dotted domain.
 */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

/**
 * Matches a leading `http://` or `https://` scheme, which domain settings drop.
 */
const HTTP_SCHEME_PATTERN = /^https?:\/\//;

/**
 * An ASCII DNS label, including punycode, with no leading or trailing hyphen.
 */
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

/**
 * Matches a string made only of digits, the form of a positive integer setting.
 */
const DIGITS_ONLY_PATTERN = /^\d+$/u;

/**
 * Trailing slashes removed from custom domains and identity provider issuers.
 */
export const TRAILING_SLASHES_PATTERN = /\/+$/u;

/**
 * Allowed `PRIVATE_NOT_FOUND_MODE` values.
 */
type PrivateNotFoundMode = 'hide' | 'reveal';

/**
 * Reads an optional, trimmed, non-empty string setting.
 */
export function optionalSetting(name: string): Config.Config<string | undefined> {
  return Config.String(name).pipe(
    Config.option,
    Config.map((value) => Option.getOrUndefined(value)?.trim() || undefined),
  );
}

/**
 * Fails a setting read with a `ConfigError` whose message names the variables at fault.
 */
export function settingFailure(message: string): Config.Config<never> {
  return Config.fail(new ConfigProvider.SourceError({ message }));
}

/**
 * Reads a lowercase hostname setting without scheme or trailing dot.
 */
export function domainSetting(name: string): Config.Config<string | undefined> {
  return optionalSetting(name).pipe(
    Config.map((value) =>
      value
        ?.toLowerCase()
        .replace(HTTP_SCHEME_PATTERN, '')
        .replace(TRAILING_SLASHES_PATTERN, '')
        .replace(/\.$/u, ''),
    ),
    Config.flatMap((host) => {
      if (host === undefined) {
        return Config.succeed<string | undefined>(undefined);
      }

      const labels = host.split('.');
      const valid =
        host.length <= 253 &&
        labels.length > 1 &&
        labels.every((label) => HOST_LABEL.test(label)) &&
        !DIGITS_ONLY_PATTERN.test(labels.at(-1) ?? '');
      return valid
        ? Config.succeed<string | undefined>(host)
        : settingFailure(`${name} must be a DNS hostname without a port, path or credentials`);
    }),
  );
}

/**
 * Reads an optional lowercase email setting, failing with a `ConfigError` that names the variable
 * when the value is not an email address.
 */
export function emailSetting(name: string): Config.Config<string | undefined> {
  return optionalSetting(name).pipe(
    Config.map((value) => value?.toLowerCase()),
    Config.flatMap((value) =>
      value === undefined || isEmail(value)
        ? Config.succeed(value)
        : settingFailure(`${name} is not a valid email address`),
    ),
  );
}

/**
 * Reads a boolean setting with a default.
 */
export function booleanSetting(name: string, fallback: boolean): Config.Config<boolean> {
  return Config.Boolean(name).pipe(Config.withDefault(fallback));
}

/**
 * Reads an optional positive integer setting, failing with a `ConfigError` that names the variable
 * when the value is not a positive integer.
 */
export function positiveIntegerSetting(name: string): Config.Config<number | undefined> {
  return optionalSetting(name).pipe(
    Config.flatMap((value) => {
      if (value === undefined) {
        return Config.succeed(undefined);
      }

      const parsed = Number(value);
      const isPositiveInteger =
        DIGITS_ONLY_PATTERN.test(value) && Number.isSafeInteger(parsed) && parsed > 0;
      return isPositiveInteger
        ? Config.succeed(parsed)
        : settingFailure(`${name} must be a positive integer`);
    }),
  );
}

/**
 * Reads the `PRIVATE_NOT_FOUND_MODE` setting, defaulting to `hide`.
 */
export function privateNotFoundModeSetting(name: string): Config.Config<PrivateNotFoundMode> {
  return optionalSetting(name).pipe(
    Config.flatMap((value) =>
      value === undefined || value === 'hide' || value === 'reveal'
        ? Config.succeed<PrivateNotFoundMode>(value ?? 'hide')
        : settingFailure(`${name} must be "hide" or "reveal"`),
    ),
  );
}

/**
 * Reads whether a secret setting is present without keeping its value.
 */
export function secretConfigured(name: string): Config.Config<boolean> {
  return optionalSetting(name).pipe(Config.map((value) => value !== undefined));
}

/**
 * Checks the basic shape of an email address.
 */
function isEmail(value: string): boolean {
  return value.length <= MAX_EMAIL_LENGTH && EMAIL_PATTERN.test(value);
}
