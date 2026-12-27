/**
 * Cloudflare bindings and configuration values required by the Docker registry Worker.
 */
export interface Env {
  /**
   * Minimum severity for structured Worker logs.
   */
  LOG_LEVEL?: string;

  /**
   * D1 database binding for registry metadata.
   */
  DB: D1Database;

  /**
   * R2 bucket binding for layer blobs, manifests, and temporary uploads.
   */
  BUCKET: R2Bucket;

  /**
   * Public base URL advertised in generated OpenAPI documents and auth challenges.
   */
  DOCKER_REGISTRY_PUBLIC_URL: string;

  /**
   * Docker token-service value used in `WWW-Authenticate` challenges.
   */
  DOCKER_REGISTRY_SERVICE: string;

  /**
   * Deployment switch for Docker bearer-token authentication.
   */
  DOCKER_REQUIRE_AUTH?: string;

  /**
   * Bearer token lifetime in seconds, as a decimal string from the Worker vars.
   */
  DOCKER_BEARER_TTL_SECONDS: string;

  /**
   * Maximum accepted manifest body size.
   */
  MAX_MANIFEST_BYTES: string;

  /**
   * Maximum accepted blob size.
   */
  MAX_BLOB_BYTES: string;

  /**
   * Enables Docker manifest delete behavior when set to true.
   */
  DOCKER_ENABLE_DELETE?: string;
}
