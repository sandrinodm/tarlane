/**
 * Workers runtime compatibility shared by every Tarlane Worker.
 */
export const compatibility = {
  /**
   * Cloudflare Workers compatibility date pinned across all deployed Workers.
   */
  date: '2026-12-03',

  /**
   * Workers compatibility flags enabling Node.js built-ins.
   */
  flags: ['nodejs_compat'],
};

/**
 * Non-secret defaults used for production, local tests and boot probes.
 */
export const npmLimits = {
  /**
   * Maximum compressed tarball size in bytes.
   */
  MAX_PUBLISH_BYTES: '52428800',

  /**
   * JSON envelope size including base64 overhead.
   */
  MAX_JSON_BODY_BYTES: '73400320',

  /**
   * Maximum README length in bytes.
   */
  MAX_README_BYTES: '262144',
};

/**
 * Docker sizes are bytes and the bearer lifetime is in seconds.
 */
export const dockerLimits = {
  /**
   * Bearer session lifetime in seconds.
   */
  DOCKER_BEARER_TTL_SECONDS: '900',

  /**
   * Largest accepted OCI manifest.
   */
  MAX_MANIFEST_BYTES: '4194304',

  /**
   * Maximum size of one layer.
   */
  MAX_BLOB_BYTES: '5368709120',
};

/**
 * Default idle session lifetime of one hour.
 */
export const DEFAULT_SESSION_IDLE_LIFETIME_SECONDS = 3600;

/**
 * Default absolute session lifetime of one hour. OIDC providers receive it as `max_age`, so users
 * re-authenticate at the identity provider at least this often.
 */
export const DEFAULT_SESSION_ABSOLUTE_LIFETIME_SECONDS = 3600;
