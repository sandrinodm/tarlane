import { integerOr, optionalString, parseRequireAuth as parseAuthToggle } from '@tarlane/workers';
import { dockerLimits } from '@tarlane/workers/defaults';
import { Config, Context, Effect, Layer, Option } from 'effect';

/**
 * Default maximum manifest body size.
 */
const DEFAULT_MAX_MANIFEST_BYTES = Number(dockerLimits.MAX_MANIFEST_BYTES);

/**
 * Default maximum blob size.
 */
const DEFAULT_MAX_BLOB_BYTES = Number(dockerLimits.MAX_BLOB_BYTES);

/**
 * Default bearer token lifetime in seconds.
 */
const DEFAULT_BEARER_TTL_SECONDS = Number(dockerLimits.DOCKER_BEARER_TTL_SECONDS);

/**
 * Matches trailing slashes on the public URL, which are dropped before it is advertised.
 */
const TRAILING_SLASHES_PATTERN = /\/+$/;

/**
 * Docker registry settings parsed from Worker vars.
 */
export type DockerSettings = {
  /**
   * Public base URL advertised in auth challenges and OpenAPI documents.
   */
  readonly publicUrl: string;

  /**
   * Token-service name advertised in `WWW-Authenticate` challenges.
   */
  readonly service: string;

  /**
   * Basic-auth realm used by the token endpoint challenge.
   */
  readonly tokenRealm: string;

  /**
   * Whether every Docker route requires a bearer token.
   */
  readonly requireAuth: boolean;

  /**
   * Whether scoped delete grants may delete manifests and tags.
   */
  readonly enableDelete: boolean;

  /**
   * Bearer token lifetime in seconds.
   */
  readonly bearerTtlSeconds: number;

  /**
   * Maximum accepted manifest body size in bytes.
   */
  readonly maxManifestBytes: number;

  /**
   * Maximum accepted blob size in bytes.
   */
  readonly maxBlobBytes: number;
};

/**
 * Config description for every Docker registry setting.
 */
const dockerSettings = Config.all({
  // Parsed as a URL so a malformed value is a ConfigError naming the var
  // rather than a TypeError thrown while mapping the settings.
  publicUrl: Config.URL('DOCKER_REGISTRY_PUBLIC_URL').pipe(Config.option),
  service: optionalString('DOCKER_REGISTRY_SERVICE'),
  requireAuth: optionalString('DOCKER_REQUIRE_AUTH').pipe(
    Config.map((value) => parseRequireAuth(Option.getOrUndefined(value))),
  ),
  enableDelete: optionalString('DOCKER_ENABLE_DELETE').pipe(
    Config.map((value) => Option.getOrUndefined(value)?.trim().toLowerCase() === 'true'),
  ),
  bearerTtlSeconds: integerOr('DOCKER_BEARER_TTL_SECONDS', DEFAULT_BEARER_TTL_SECONDS, 1),
  maxManifestBytes: integerOr('MAX_MANIFEST_BYTES', DEFAULT_MAX_MANIFEST_BYTES, 0),
  maxBlobBytes: integerOr('MAX_BLOB_BYTES', DEFAULT_MAX_BLOB_BYTES, 0),
}).pipe(
  Config.map((raw): DockerSettings => {
    const url = Option.getOrElse(raw.publicUrl, () => new URL('http://localhost'));
    return {
      publicUrl: url.href.replace(TRAILING_SLASHES_PATTERN, ''),
      service: Option.getOrElse(raw.service, () => url.host),
      tokenRealm: Option.getOrElse(raw.service, () => 'docker-registry'),
      requireAuth: raw.requireAuth,
      enableDelete: raw.enableDelete,
      bearerTtlSeconds: raw.bearerTtlSeconds,
      maxManifestBytes: raw.maxManifestBytes,
      maxBlobBytes: raw.maxBlobBytes,
    };
  }),
);

/**
 * Parsed Docker registry configuration.
 */
export class DockerConfig extends Context.Service<DockerConfig, DockerSettings>()(
  '@tarlane/docker-registry/DockerConfig',
) {
  /**
   * Loads settings from the active ConfigProvider.
   */
  static readonly layer = Layer.effect(DockerConfig, Effect.orDie(dockerSettings));
}

/**
 * Parses the Docker auth toggle. Anything other than an explicit false-like value keeps
 * authentication on, so a typo fails closed.
 */
export function parseRequireAuth(value: string | undefined): boolean {
  return parseAuthToggle(value);
}
