/**
 * Registry setup snippets derived from the configured registry origin.
 */
export type RegistryClientConfig = {
  /**
   * Registry URL used by npm commands.
   */
  registryUrl: string;

  /**
   * Registry auth target used by npm auth-token configuration.
   */
  registryAuthTarget: string;

  /**
   * Global npmrc configuration example.
   */
  globalNpmrc: string;

  /**
   * Scoped npmrc configuration example.
   */
  scopedNpmrc: string;

  /**
   * Command for storing registry authentication tokens.
   */
  authTokenCommand: string;

  /**
   * Commands used to verify registry authentication.
   */
  verificationCommands: string;

  /**
   * Package install example command.
   */
  installCommand: string;

  /**
   * Package publish example command.
   */
  publishCommand: string;

  /**
   * Trusted publishing example command.
   */
  trustedPublishCommand: string;
};

/**
 * Defines the environment variable name used for registry tokens.
 */
const registryTokenEnv = 'TARLANE_NPM_TOKEN';

/**
 * Matches the slashes at the end of a URL or URL path.
 */
const TRAILING_SLASHES_PATTERN = /\/+$/u;

/**
 * Builds npm setup snippets for the configured registry URL.
 */
export function createRegistryClientConfig(registryUrlInput: string): RegistryClientConfig {
  const registryUrl = normalizeRegistryUrl(registryUrlInput);
  const registryAuthTarget = authTargetForRegistryUrl(registryUrl);
  return {
    registryUrl,
    registryAuthTarget,
    globalNpmrc: `registry=${registryUrl}
//${registryAuthTarget}:_authToken=\${${registryTokenEnv}}`,
    scopedNpmrc: `@your-org:registry=${registryUrl}
//${registryAuthTarget}:_authToken=\${${registryTokenEnv}}`,
    authTokenCommand: `export ${registryTokenEnv}="npm_..."`,
    verificationCommands: `npm ping  --registry=${registryUrl}
npm whoami  --registry=${registryUrl}
npm view @your-org/package  --registry=${registryUrl}`,
    installCommand: `npm install @your-org/package  --registry=${registryUrl}`,
    publishCommand: `npm publish  --registry=${registryUrl}`,
    trustedPublishCommand: `npm publish  --provenance  --registry=${registryUrl}`,
  };
}

/**
 * Normalizes the registry URL for command display.
 */
function normalizeRegistryUrl(registryUrl: string): string {
  const normalizedRegistryUrl = registryUrl.trim().replace(TRAILING_SLASHES_PATTERN, '');
  if (normalizedRegistryUrl.length === 0) {
    throw new Error(
      'NPM_REGISTRY_PUBLIC_URL must be configured before rendering npm registry setup instructions.',
    );
  }

  return normalizedRegistryUrl;
}

/**
 * Builds the npm auth-token target for a registry URL.
 */
function authTargetForRegistryUrl(registryUrl: string): string {
  const url = new URL(registryUrl);
  const path = url.pathname.replace(TRAILING_SLASHES_PATTERN, '');
  return `${url.host}${path}/`;
}
