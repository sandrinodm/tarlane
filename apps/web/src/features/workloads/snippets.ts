import { isLiteralCiEnvironment, isSafeCiComment } from '@tarlane/trusted-publishing';

import npmAuthScript from './tarlane-npm-auth.mjs.txt?raw';

/**
 * Placeholder registry origin used when `NPM_REGISTRY_PUBLIC_URL` is not configured.
 */
export const PLACEHOLDER_REGISTRY_URL = 'https://registry.example.com';

/**
 * Path the setup snippets use for the committed helper script.
 */
export const HELPER_SCRIPT_PATH = 'scripts/tarlane-npm-auth.mjs';

/**
 * Matches the trailing slashes a registry URL may end with.
 */
const TRAILING_SLASHES_PATTERN = /\/+$/u;

/**
 * Dependency-free helper (Node 18+) that exchanges the CI job's OIDC identity for a short-lived,
 * read-only Tarlane npm token. Users commit it because it cannot be installed from Tarlane before
 * authenticating. The documentation ships the same text.
 */
export const TARLANE_NPM_AUTH_SCRIPT = npmAuthScript;

/**
 * Registry details the setup snippets are built from.
 */
export type SetupContext = {
  /**
   * Registry origin without a trailing slash, such as `https://registry.example.com`.
   */
  registryUrl: string;

  /**
   * Host of the registry, such as `registry.example.com`.
   */
  registryHost: string;

  /**
   * Audience the workload requires in OIDC tokens.
   */
  audience: string;

  /**
   * Whether the audience differs from the helper's default `npm:<hostname>`, so
   * `TARLANE_OIDC_AUDIENCE` must be set.
   */
  needsAudienceOverride: boolean;

  /**
   * Whether the registry URL is a placeholder because none is configured.
   */
  isPlaceholder: boolean;
};

/**
 * One labeled install command for a package manager.
 */
export type ClientCommand = {
  /**
   * Package manager the command is for.
   */
  client: 'npm' | 'pnpm' | 'Yarn Berry' | 'Bun';

  /**
   * Command to paste into the provider's install step.
   */
  command: string;
};

/**
 * Optional selectors from the workload that shape the snippets.
 */
export type SnippetSelectors = {
  /**
   * GitHub workflow file or GitLab CI config file the workload pins, when any.
   */
  configFile?: string | null | undefined;

  /**
   * Deployment environment the workload pins, when any.
   */
  environment?: string | null | undefined;
};

/**
 * Builds the snippet context from the workload's registry URL and audience.
 */
export function createSetupContext(registryUrlInput: string, audience: string): SetupContext {
  const trimmed = registryUrlInput.trim().replace(TRAILING_SLASHES_PATTERN, '');
  const isPlaceholder = trimmed.length === 0 || !isRegistryOrigin(trimmed);
  const registryUrl = isPlaceholder ? PLACEHOLDER_REGISTRY_URL : trimmed;
  const url = new URL(registryUrl);
  return {
    registryUrl,
    registryHost: url.host,
    audience,
    needsAudienceOverride: audience !== `npm:${url.hostname}`,
    isPlaceholder,
  };
}

/**
 * Environment variables the helper reads, as `NAME=value` lines.
 */
export function helperEnvironment(context: SetupContext): string {
  return [
    `TARLANE_REGISTRY_URL=${context.registryUrl}`,
    ...(context.needsAudienceOverride ? [`TARLANE_OIDC_AUDIENCE=${context.audience}`] : []),
  ].join('\n');
}

/**
 * Checked-in project `.npmrc` that routes a scope to Tarlane; it holds no credentials.
 */
export function projectNpmrc(context: SetupContext): string {
  return `@your-org:registry=${context.registryUrl}/`;
}

/**
 * Checked-in Yarn Berry `.yarnrc.yml` that reads the token the helper prints.
 */
export function yarnrc(
  context: SetupContext,
  scopes: ReadonlyArray<string> = [],
  unscoped = false,
): string {
  const names = scopes.map((scope) => JSON.stringify(scope.slice(1)));
  if (!names.length && !unscoped) {
    names.push('your-org');
  }

  const config = 'npmRegistryServer: ' + JSON.stringify(context.registryUrl);
  const auth = 'npmAuthToken: "${TARLANE_NPM_TOKEN:-}"';
  return [
    ...(unscoped ? [config, auth] : []),
    ...(names.length ? ['npmScopes:'] : []),
    ...names.map((name) => '  ' + name + ':\n    ' + config + '\n    ' + auth),
  ].join('\n');
}

/**
 * Vercel Install Command for each package manager.
 */
export function vercelInstallCommands(): Array<ClientCommand> {
  return [
    { client: 'npm', command: `node ${HELPER_SCRIPT_PATH} && npm ci` },
    { client: 'pnpm', command: `node ${HELPER_SCRIPT_PATH} && pnpm install --frozen-lockfile` },
    {
      client: 'Yarn Berry',
      command:
        `TARLANE_NPM_TOKEN="$(node ${HELPER_SCRIPT_PATH} --print)" && ` +
        'export TARLANE_NPM_TOKEN && yarn install --immutable',
    },
    { client: 'Bun', command: `node ${HELPER_SCRIPT_PATH} && bun install --frozen-lockfile` },
  ];
}

/**
 * GitHub Actions job that authenticates installs with the workflow's OIDC token.
 */
export function githubInstallWorkflow(
  context: SetupContext,
  selectors: SnippetSelectors = {},
): string {
  const problem = snippetSelectorProblem('github', selectors);
  if (problem !== null) {
    return problem;
  }

  return `# .github/workflows/${selectors.configFile ?? 'ci.yml'}
jobs:
  install:
    runs-on: ubuntu-latest${environmentLine(selectors.environment, '    ')}
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 24
      - run: node ${HELPER_SCRIPT_PATH}
        env:
${yamlEnvironment(context, '          ')}
      - run: npm ci`;
}

/**
 * GitHub Actions job that publishes with npm's built-in OIDC exchange.
 */
export function githubPublishWorkflow(
  context: SetupContext,
  selectors: SnippetSelectors = {},
): string {
  const problem = snippetSelectorProblem('github', selectors);
  if (problem !== null) {
    return problem;
  }

  return `# .github/workflows/${selectors.configFile ?? 'release.yml'}
jobs:
  publish:
    runs-on: ubuntu-latest${environmentLine(selectors.environment, '    ')}
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 24
      # npm 11.5.1 or newer exchanges the OIDC token itself.
      - run: npm install --global npm@latest
      - run: npm publish --provenance --registry=${context.registryUrl}/`;
}

/**
 * GitLab CI/CD job that requests an ID token for the helper.
 */
export function gitlabInstallJob(context: SetupContext, selectors: SnippetSelectors = {}): string {
  const problem = snippetSelectorProblem('gitlab', selectors);
  if (problem !== null) {
    return problem;
  }

  return `# ${selectors.configFile ?? '.gitlab-ci.yml'}
install:
  image: node:24${environmentLine(selectors.environment, '  ')}
  id_tokens:
    TARLANE_ID_TOKEN:
      aud: ${context.audience}
  variables:
${yamlEnvironment(context, '    ')}
  script:
    - node ${HELPER_SCRIPT_PATH}
    - npm ci`;
}

/**
 * GitLab CI/CD job that publishes with npm's built-in OIDC exchange.
 */
export function gitlabPublishJob(context: SetupContext, selectors: SnippetSelectors = {}): string {
  const problem = snippetSelectorProblem('gitlab', selectors);
  if (problem !== null) {
    return problem;
  }

  return `# ${selectors.configFile ?? '.gitlab-ci.yml'}
publish:
  image: node:24${environmentLine(selectors.environment, '  ')}
  id_tokens:
    NPM_ID_TOKEN:
      aud: ${context.audience}
    SIGSTORE_ID_TOKEN:
      aud: sigstore
  script:
    - npm install --global npm@latest
    - npm publish --provenance --registry=${context.registryUrl}/`;
}

/**
 * CircleCI steps that fetch an OIDC token for the helper.
 */
export function circleciInstallSteps(context: SetupContext): string {
  const audienceOverride = context.needsAudienceOverride
    ? `TARLANE_OIDC_AUDIENCE=${context.audience} `
    : '';
  return `- run:
    name: Authenticate to Tarlane
    command: |
      export TARLANE_ID_TOKEN="$(circleci run oidc get --claims '{"aud":"${context.audience}"}')"
      TARLANE_REGISTRY_URL=${context.registryUrl} ${audienceOverride}node ${HELPER_SCRIPT_PATH}
- run: npm ci`;
}

/**
 * CircleCI step that publishes with npm's built-in OIDC exchange.
 */
export function circleciPublishSteps(context: SetupContext): string {
  return `- run:
    name: Publish to Tarlane
    command: |
      export NPM_ID_TOKEN="$(circleci run oidc get --claims '{"aud":"${context.audience}"}')"
      npm install --global npm@latest
      npm publish --registry=${context.registryUrl}/`;
}

/**
 * Manual exchange with curl, for debugging a CI identity.
 */
export function curlExchange(context: SetupContext): string {
  return `curl -fsS -X POST -H "Authorization: Bearer $ID_TOKEN" \\
  ${context.registryUrl}/-/tarlane/v1/oidc/token/exchange/install`;
}

/**
 * Withholds a workflow when a stored selector cannot safely be rendered.
 */
function snippetSelectorProblem(
  provider: 'github' | 'gitlab',
  selectors: SnippetSelectors,
): string | null {
  if (
    selectors.environment !== null &&
    selectors.environment !== undefined &&
    !isLiteralCiEnvironment(provider, selectors.environment)
  ) {
    return '# Update the workload to use a literal single-line environment before generating this job.';
  }

  if (
    selectors.configFile !== null &&
    selectors.configFile !== undefined &&
    !isSafeCiComment(selectors.configFile)
  ) {
    return '# Update the workload to use a single-line CI configuration filename before generating this job.';
  }

  return null;
}

/**
 * Serializes a literal string scalar so YAML preserves punctuation and string types.
 */
function environmentLine(environment: string | null | undefined, indent: string): string {
  return environment === null || environment === undefined
    ? ''
    : `\n${indent}environment: ${JSON.stringify(environment)}`;
}

/**
 * YAML mapping lines for the helper environment variables.
 */
function yamlEnvironment(context: SetupContext, indent: string): string {
  return helperEnvironment(context)
    .split('\n')
    .map((line) => {
      const separator = line.indexOf('=');
      return `${indent}${line.slice(0, separator)}: ${line.slice(separator + 1)}`;
    })
    .join('\n');
}

/**
 * Only canonical HTTPS origins are safe to interpolate into the CI commands.
 */
function isRegistryOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      url.origin === value &&
      /^https:\/\/[a-z0-9.\-:[\]]+$/u.test(value)
    );
  } catch {
    return false;
  }
}
