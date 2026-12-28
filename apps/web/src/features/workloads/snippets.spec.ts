import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vite-plus/test';
import { parse } from 'yaml';

import {
  circleciInstallSteps,
  circleciPublishSteps,
  createSetupContext,
  curlExchange,
  githubInstallWorkflow,
  githubPublishWorkflow,
  gitlabInstallJob,
  gitlabPublishJob,
  helperEnvironment,
  PLACEHOLDER_REGISTRY_URL,
  projectNpmrc,
  TARLANE_NPM_AUTH_SCRIPT,
  vercelInstallCommands,
  yarnrc,
} from './snippets.ts';

const context = createSetupContext('https://npm.acme.dev/', 'npm:npm.acme.dev');

describe('createSetupContext', () => {
  it('normalizes the registry URL and detects the default audience', () => {
    expect(context).toEqual({
      registryUrl: 'https://npm.acme.dev',
      registryHost: 'npm.acme.dev',
      audience: 'npm:npm.acme.dev',
      needsAudienceOverride: false,
      isPlaceholder: false,
    });
  });

  it.each([
    'http://npm.example.com',
    'https://npm.example.com/path',
    'https://a@b.test',
    'https://host.test?x',
    'https://host.test#x',
  ])('warns about unusable registry origin %s', (value) => {
    expect(createSetupContext(value, 'npm:example.com').isPlaceholder).toBe(true);
  });

  it('falls back to a placeholder when the registry URL is not configured', () => {
    expect(createSetupContext('', 'npm:registry.example.com')).toMatchObject({
      registryUrl: PLACEHOLDER_REGISTRY_URL,
      isPlaceholder: true,
      needsAudienceOverride: false,
    });
  });

  it('sets TARLANE_OIDC_AUDIENCE when the workload audience is not the default', () => {
    const stale = createSetupContext('https://npm.acme.dev', 'npm:old.acme.dev');
    expect(stale.needsAudienceOverride).toBe(true);
    expect(helperEnvironment(stale)).toBe(
      'TARLANE_REGISTRY_URL=https://npm.acme.dev\nTARLANE_OIDC_AUDIENCE=npm:old.acme.dev',
    );
    expect(githubInstallWorkflow(stale)).toContain('TARLANE_OIDC_AUDIENCE: npm:old.acme.dev');
    expect(circleciInstallSteps(stale)).toContain('TARLANE_OIDC_AUDIENCE=npm:old.acme.dev');
  });
});

describe('helper script', () => {
  it('calls the install exchange and writes the token to the user .npmrc', () => {
    expect(TARLANE_NPM_AUTH_SCRIPT.startsWith('#!/usr/bin/env node\n')).toBe(true);
    expect(TARLANE_NPM_AUTH_SCRIPT).toContain('/-/tarlane/v1/oidc/token/exchange/install');
    expect(TARLANE_NPM_AUTH_SCRIPT).toContain("process.env.TARLANE_REGISTRY_URL ?? ''");
    expect(TARLANE_NPM_AUTH_SCRIPT).toContain("'https://oidc.vercel.com/~token'");
    expect(TARLANE_NPM_AUTH_SCRIPT).toContain('const prefix = `//${host}/:_authToken=`;');
    expect(TARLANE_NPM_AUTH_SCRIPT).toContain(String.raw`/^https:\/\/[a-z0-9.\-:\[\]]+$/`);
  });

  it('writes to the npm user config, restricts the file first, and validates every token', () => {
    expect(TARLANE_NPM_AUTH_SCRIPT).toContain(
      "process.env.NPM_CONFIG_USERCONFIG || process.env.npm_config_userconfig || join(homedir(), '.npmrc')",
    );
    expect(TARLANE_NPM_AUTH_SCRIPT.indexOf('chmodSync(npmrc, 0o600)')).toBeLessThan(
      TARLANE_NPM_AUTH_SCRIPT.indexOf('writeFileSync(npmrc'),
    );
    expect(TARLANE_NPM_AUTH_SCRIPT).toContain('to ${npmrc}');
    expect(TARLANE_NPM_AUTH_SCRIPT).toContain("token(result.token, 'Tarlane token exchange')");
    expect(TARLANE_NPM_AUTH_SCRIPT).toContain('returned no token');
  });

  it('ships a syntactically valid Node module for the dashboard and docs', () => {
    const check = spawnSync(process.execPath, ['--input-type=module', '--check'], {
      input: TARLANE_NPM_AUTH_SCRIPT,
      encoding: 'utf8',
    });
    expect(check.stderr).toBe('');
    expect(check.status).toBe(0);
  });
});

describe('provider snippets', () => {
  it('builds Vercel Install Commands for npm, pnpm, Yarn Berry, and Bun', () => {
    expect(vercelInstallCommands()).toEqual([
      { client: 'npm', command: 'node scripts/tarlane-npm-auth.mjs && npm ci' },
      {
        client: 'pnpm',
        command: 'node scripts/tarlane-npm-auth.mjs && pnpm install --frozen-lockfile',
      },
      {
        client: 'Yarn Berry',
        command:
          'TARLANE_NPM_TOKEN="$(node scripts/tarlane-npm-auth.mjs --print)" && export TARLANE_NPM_TOKEN && yarn install --immutable',
      },
      {
        client: 'Bun',
        command: 'node scripts/tarlane-npm-auth.mjs && bun install --frozen-lockfile',
      },
    ]);
    expect(helperEnvironment(context)).toBe('TARLANE_REGISTRY_URL=https://npm.acme.dev');
    expect(projectNpmrc(context)).toBe('@your-org:registry=https://npm.acme.dev/');
    expect(yarnrc(context)).toContain('npmAuthToken: "${TARLANE_NPM_TOKEN:-}"');
  });

  it('routes each granted scope and includes a default only for unscoped packages', () => {
    const scoped = parse(yarnrc(context, ['@acme', '@true']));
    expect(Object.keys(scoped.npmScopes)).toEqual(['acme', 'true']);
    expect(scoped.npmScopes.acme.npmRegistryServer).toBe(context.registryUrl);
    expect(scoped.npmRegistryServer).toBeUndefined();
    const mixed = parse(yarnrc(context, ['@acme'], true));
    expect(mixed.npmRegistryServer).toBe(context.registryUrl);
    expect(mixed.npmScopes.acme.npmAuthToken).toBe('${TARLANE_NPM_TOKEN:-}');
    expect(parse(yarnrc(context, [], true)).npmScopes).toBeUndefined();
  });

  it('grants GitHub jobs an OIDC token for installs and publishes', () => {
    const install = githubInstallWorkflow(context, {
      configFile: 'ci.yml',
      environment: 'production',
    });
    expect(install).toContain('# .github/workflows/ci.yml');
    expect(install).toContain('environment: "production"');
    expect(install).toContain('      id-token: write');
    expect(install).toContain('TARLANE_REGISTRY_URL: https://npm.acme.dev');
    expect(install).toContain('- run: node scripts/tarlane-npm-auth.mjs');

    const publish = githubPublishWorkflow(context, { configFile: 'release.yml' });
    expect(publish).toContain('# .github/workflows/release.yml');
    expect(publish).toContain('      id-token: write');
    expect(publish).toContain('npm publish --provenance --registry=https://npm.acme.dev/');
  });

  it.each(['on', 'null', 'qa: ready # 2', 'qa [blue] "east"'])(
    'preserves %s as a single literal YAML environment',
    (environment) => {
      expect(parse(githubInstallWorkflow(context, { environment }))).toMatchObject({
        jobs: { install: { environment } },
      });
      expect(parse(githubPublishWorkflow(context, { environment }))).toMatchObject({
        jobs: { publish: { environment } },
      });
      expect(parse(gitlabInstallJob(context, { environment }))).toMatchObject({
        install: { environment },
      });
      expect(parse(gitlabPublishJob(context, { environment }))).toMatchObject({
        publish: { environment },
      });
    },
  );

  it('withholds generated jobs for unsafe legacy selectors', () => {
    for (const render of [
      githubInstallWorkflow,
      githubPublishWorkflow,
      gitlabInstallJob,
      gitlabPublishJob,
    ]) {
      expect(parse(render(context, { environment: 'production\nid-token: write' }))).toBeNull();
      expect(parse(render(context, { environment: '' }))).toBeNull();
      expect(parse(render(context, { configFile: 'ci.yml\ninjected: true' }))).toBeNull();
    }

    expect(
      parse(githubInstallWorkflow(context, { environment: '${{ inputs.environment }}' })),
    ).toBeNull();
    expect(
      parse(gitlabInstallJob(context, { environment: 'prod/$CI_COMMIT_REF_SLUG' })),
    ).toBeNull();
  });

  it('requests GitLab id_tokens with the registry audience', () => {
    const install = gitlabInstallJob(context);
    expect(install).toContain('  id_tokens:\n    TARLANE_ID_TOKEN:\n      aud: npm:npm.acme.dev');
    expect(install).toContain('    TARLANE_REGISTRY_URL: https://npm.acme.dev');
    expect(gitlabPublishJob(context)).toContain('NPM_ID_TOKEN:\n      aud: npm:npm.acme.dev');
  });

  it('fetches CircleCI OIDC tokens with the registry audience', () => {
    expect(circleciInstallSteps(context)).toContain(
      `export TARLANE_ID_TOKEN="$(circleci run oidc get --claims '{"aud":"npm:npm.acme.dev"}')"`,
    );
    expect(circleciInstallSteps(context)).toContain(
      'TARLANE_REGISTRY_URL=https://npm.acme.dev node scripts/tarlane-npm-auth.mjs',
    );
    expect(circleciPublishSteps(context)).toContain('export NPM_ID_TOKEN=');
    expect(curlExchange(context)).toContain(
      'https://npm.acme.dev/-/tarlane/v1/oidc/token/exchange/install',
    );
  });
});
