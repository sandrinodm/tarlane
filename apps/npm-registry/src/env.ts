/**
 * Cloudflare bindings and configuration values required by the registry Worker.
 *
 * The Alchemy stack binds these values at deploy time, while TypeScript uses this interface to keep
 * handlers explicit about storage, public URL, and policy settings.
 */
export interface Env {
  /**
   * Minimum severity for structured Worker logs.
   */
  LOG_LEVEL?: string;

  /**
   * D1 database binding for registry metadata.
   *
   * Package documents, versions, tokens, trusted publishers, search rows, and audit events all use
   * this database.
   */
  DB: D1Database;

  /**
   * R2 bucket binding for package artifacts.
   *
   * Tarballs, large README files, provenance documents, and signatures should be stored here
   * instead of in D1.
   */
  BUCKET: R2Bucket;

  /**
   * Public base URL advertised in generated OpenAPI documents.
   *
   * This lets local and deployed Workers produce accurate documentation without hard-coding
   * environment-specific hostnames in route code.
   */
  NPM_REGISTRY_PUBLIC_URL: string;

  /**
   * Expected audience for OIDC trusted publishing exchanges.
   *
   * OIDC exchange routes reject tokens minted for any other audience.
   */
  OIDC_AUDIENCE: string;

  /**
   * Optional secret used to hash OIDC JWT identifiers before replay storage.
   *
   * Production deployments should provide this as a secret binding rather than a plain-text
   * variable.
   */
  OIDC_REPLAY_HASH_SECRET?: string;

  /**
   * Maximum accepted publish artifact size, represented as a string binding.
   *
   * Worker vars are strings, so publish validation should parse this value before comparing upload
   * sizes.
   */
  MAX_PUBLISH_BYTES: string;

  /**
   * Maximum accepted JSON request body size.
   *
   * Publish payloads include base64-encoded tarballs, so this limit is larger than
   * `MAX_PUBLISH_BYTES` while still preventing unbounded body parsing.
   */
  MAX_JSON_BODY_BYTES?: string;

  /**
   * Maximum README size accepted for publish storage.
   *
   * README content is stored in R2 and referenced by version metadata.
   */
  MAX_README_BYTES?: string;

  /**
   * Fallback for `MAX_README_BYTES`, read only when that variable is unset.
   */
  MAX_README_BYTES_IN_D1?: string;

  /**
   * Controls whether private package misses are hidden or revealed.
   *
   * `hide` supports npm-style security behavior by returning not-found for unauthorized private
   * packages.
   */
  PRIVATE_NOT_FOUND_MODE: 'hide' | 'reveal';

  /**
   * Optional deployment switch that makes the registry require authentication before serving routes
   * that are otherwise public.
   */
  REGISTRY_REQUIRE_AUTH?: string;

  /**
   * PKCS#8 ECDSA P-256 private key (PEM or base64) for registry signatures.
   */
  NPM_SIGNING_PRIVATE_KEY?: string;

  /**
   * Analytics Engine dataset receiving one data point per tarball download.
   */
  DOWNLOADS?: AnalyticsEngineDataset;

  /**
   * Analytics Engine dataset name, used by the SQL API for download counts.
   */
  DOWNLOADS_DATASET?: string;

  /**
   * Cloudflare account id for Analytics Engine SQL queries.
   */
  CLOUDFLARE_ACCOUNT_ID?: string;

  /**
   * API token with Account Analytics read access for download counts.
   */
  ANALYTICS_API_TOKEN?: string;

  /**
   * Optional GitHub token for resolving repository ids of private repositories when creating GitHub
   * trusted publishers.
   */
  TRUSTED_PUBLISHING_GITHUB_TOKEN?: string;

  /**
   * Optional GitLab token for resolving project ids of private projects when creating GitLab
   * trusted publishers.
   */
  TRUSTED_PUBLISHING_GITLAB_TOKEN?: string;
}
