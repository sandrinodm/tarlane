import {
  integerOr,
  optionalString,
  parseIntegerOr,
  parseRequireAuth as parseAuthToggle,
} from '@tarlane/workers';
import { npmLimits } from '@tarlane/workers/defaults';
import { Config, Context, Effect, Layer, Option, Redacted } from 'effect';

/**
 * Default maximum tarball size accepted by publish validation.
 */
const DEFAULT_MAX_PUBLISH_BYTES = Number(npmLimits.MAX_PUBLISH_BYTES);

/**
 * Default maximum JSON request body size; publish bodies embed base64 tarballs.
 */
const DEFAULT_MAX_JSON_BODY_BYTES = Number(npmLimits.MAX_JSON_BODY_BYTES);

/**
 * Default maximum README size stored with a published version.
 */
const DEFAULT_MAX_README_BYTES = Number(npmLimits.MAX_README_BYTES);

/**
 * Ceiling for README capture during streamed archive inspection, in bytes.
 */
const MAX_RETAINED_README_BYTES = 1024 * 1024;

/**
 * Registry settings parsed from Worker vars and secrets.
 */
export type RegistrySettings = {
  /**
   * Public base URL used for tarball links and generated OpenAPI documents.
   */
  readonly publicUrl: string;

  /**
   * Expected audience for OIDC trusted publishing exchanges.
   *
   * Defaults to `npm:<public host>` when `OIDC_AUDIENCE` is unset, so a Worker served from a
   * generated `workers.dev` URL still has a stable audience. An explicitly blank value stays empty
   * and makes exchanges fail closed.
   */
  readonly oidcAudience: string;

  /**
   * Optional secret used to hash OIDC JWT identifiers before replay storage.
   */
  readonly oidcReplayHashSecret: Option.Option<Redacted.Redacted>;

  /**
   * Maximum accepted tarball size in bytes.
   */
  readonly maxPublishBytes: number;

  /**
   * Maximum accepted JSON request body size in bytes.
   */
  readonly maxJsonBodyBytes: number;

  /**
   * Maximum README size in bytes.
   */
  readonly maxReadmeBytes: number;

  /**
   * Whether private package misses reveal that a package exists.
   */
  readonly privateNotFoundMode: 'hide' | 'reveal';

  /**
   * Whether every route except the OIDC exchange requires a registry token.
   */
  readonly requireAuth: boolean;

  /**
   * PKCS#8 ECDSA P-256 key used for `dist.signatures`; signing is off without it.
   */
  readonly signingPrivateKey: Option.Option<Redacted.Redacted>;

  /**
   * Cloudflare account id for Analytics Engine download queries.
   */
  readonly cloudflareAccountId: Option.Option<string>;

  /**
   * API token with Analytics Engine read access for download queries.
   */
  readonly analyticsApiToken: Option.Option<Redacted.Redacted>;

  /**
   * Analytics Engine dataset name that download events are written to.
   */
  readonly downloadsDataset: string;

  /**
   * Optional GitHub token (`TRUSTED_PUBLISHING_GITHUB_TOKEN`) used to look up repository ids for
   * trusted publishers, needed for private repositories.
   */
  readonly trustedPublishingGithubToken: Option.Option<Redacted.Redacted>;

  /**
   * Optional GitLab token (`TRUSTED_PUBLISHING_GITLAB_TOKEN`) used to look up project ids for
   * trusted publishers, needed for private projects.
   */
  readonly trustedPublishingGitlabToken: Option.Option<Redacted.Redacted>;
};

/**
 * Config description for every registry setting.
 */
const registrySettings = Config.all({
  publicUrl: Config.String('NPM_REGISTRY_PUBLIC_URL').pipe(Config.withDefault('')),
  oidcAudience: optionalString('OIDC_AUDIENCE'),
  oidcReplayHashSecret: Config.Redacted('OIDC_REPLAY_HASH_SECRET').pipe(Config.option),
  maxPublishBytes: integerOr('MAX_PUBLISH_BYTES', DEFAULT_MAX_PUBLISH_BYTES, 1),
  maxJsonBodyBytes: integerOr('MAX_JSON_BODY_BYTES', DEFAULT_MAX_JSON_BODY_BYTES, 1),
  maxReadmeBytes: Config.all([
    optionalString('MAX_README_BYTES'),
    optionalString('MAX_README_BYTES_IN_D1'),
  ]).pipe(
    Config.map(([current, legacy]) =>
      Math.min(
        parsePositiveInteger(
          Option.getOrUndefined(Option.orElse(current, () => legacy)),
          DEFAULT_MAX_README_BYTES,
        ),
        MAX_RETAINED_README_BYTES,
      ),
    ),
  ),
  privateNotFoundMode: optionalString('PRIVATE_NOT_FOUND_MODE').pipe(
    Config.map((value) =>
      Option.getOrUndefined(value) === 'reveal' ? ('reveal' as const) : ('hide' as const),
    ),
  ),
  requireAuth: optionalString('REGISTRY_REQUIRE_AUTH').pipe(
    Config.map((value) => parseRequireAuth(Option.getOrUndefined(value))),
  ),
  signingPrivateKey: Config.Redacted('NPM_SIGNING_PRIVATE_KEY').pipe(Config.option),
  cloudflareAccountId: optionalString('CLOUDFLARE_ACCOUNT_ID'),
  analyticsApiToken: Config.Redacted('ANALYTICS_API_TOKEN').pipe(Config.option),
  downloadsDataset: Config.String('DOWNLOADS_DATASET').pipe(Config.withDefault('npm_downloads')),
  trustedPublishingGithubToken: trimmedRedacted('TRUSTED_PUBLISHING_GITHUB_TOKEN'),
  trustedPublishingGitlabToken: trimmedRedacted('TRUSTED_PUBLISHING_GITLAB_TOKEN'),
}).pipe(
  Config.map(({ oidcAudience, ...settings }): RegistrySettings => ({
    ...settings,
    oidcAudience: Option.match(oidcAudience, {
      onNone: () => defaultOidcAudience(settings.publicUrl),
      onSome: (value) => value.trim(),
    }),
  })),
);

/**
 * Parsed registry configuration.
 */
export class RegistryConfig extends Context.Service<RegistryConfig, RegistrySettings>()(
  '@tarlane/npm-registry/RegistryConfig',
) {
  /**
   * Loads settings from the active ConfigProvider. Invalid optional limits fall back to defaults
   * instead of failing, since Worker vars are plain strings.
   */
  static readonly layer = Layer.effect(RegistryConfig, Effect.orDie(registrySettings));
}

/**
 * Parses the registry-wide auth toggle. Anything other than an explicit false-like value keeps
 * authentication on, so a typo fails closed.
 */
export function parseRequireAuth(value: string | undefined): boolean {
  return parseAuthToggle(value);
}

/**
 * Parses positive integer vars with a safe fallback for missing or invalid values.
 */
export function parsePositiveInteger(value: string | undefined, fallback: number): number {
  return parseIntegerOr(value, fallback, 1);
}

/**
 * Reads an optional secret var, trimming whitespace and treating a blank value as unset.
 */
function trimmedRedacted(name: string): Config.Config<Option.Option<Redacted.Redacted>> {
  return Config.Redacted(name).pipe(
    Config.option,
    Config.map((value) =>
      Option.filter(
        Option.map(value, (secret) => Redacted.make(Redacted.value(secret).trim())),
        (secret) => Redacted.value(secret) !== '',
      ),
    ),
  );
}

/**
 * Derives npm's trusted publishing audience from the registry public URL.
 *
 * Npm requests `npm:<hostname>`, so the port is excluded.
 */
export function defaultOidcAudience(publicUrl: string): string {
  try {
    return `npm:${new URL(publicUrl).hostname}`;
  } catch {
    return '';
  }
}
