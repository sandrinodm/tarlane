import { Effect } from 'effect';

import type { CliOperatorError } from '../errors.ts';
import type { ConfigFileInput, EffectiveSettings } from '../schemas.ts';
import type { LoginProviderId } from '../stack/stack.ts';

import { mergeEffectiveSettings } from '../policy/settings.ts';
import { OperatorConsole } from '../services/console.ts';
import { enabledLoginProviders } from '../stack/stack.ts';
import { formatCallbackLines } from './shared.ts';

/**
 * Prompts for the hostname mode. A stage with custom hostnames first lists them and offers to keep
 * them, so they are only removed by choosing that explicitly.
 */
const promptDomainMode = Effect.fnUntraced(function* (base: EffectiveSettings) {
  const console = yield* OperatorConsole;
  const message = 'Choose hostname mode for Tarlane services';
  if (
    base.webDomain === undefined &&
    base.npmDomain === undefined &&
    base.dockerDomain === undefined
  ) {
    return yield* console.promptSelect<'custom' | 'keep' | 'workers_dev'>({
      message,
      choices: [
        {
          title: 'Generated workers.dev URLs (two-step login callback setup)',
          value: 'workers_dev',
        },
        {
          title: 'Custom domains (zones already in your Cloudflare account)',
          value: 'custom',
        },
      ],
    });
  }

  yield* console.writeOut('Current hostnames of this stage:');
  yield* console.writeOut(`  Dashboard:       ${base.webDomain ?? 'generated workers.dev URL'}`);
  yield* console.writeOut(`  npm Registry:    ${base.npmDomain ?? 'generated workers.dev URL'}`);
  yield* console.writeOut(`  Docker Registry: ${base.dockerDomain ?? 'generated workers.dev URL'}`);
  return yield* console.promptSelect<'custom' | 'keep' | 'workers_dev'>({
    message,
    choices: [
      { title: 'Keep the current hostnames', value: 'keep' },
      {
        title: 'Change custom domains (zones already in your Cloudflare account)',
        value: 'custom',
      },
      {
        title:
          'Remove all custom domains and use generated workers.dev URLs (breaks existing clients and login callbacks)',
        value: 'workers_dev',
      },
    ],
  });
});

/**
 * Prompts for custom hostnames, keeps the current ones, or clears them when `workers.dev` mode is
 * chosen.
 */
const promptDomainSetup = Effect.fnUntraced(function* (stage: string, base: EffectiveSettings) {
  const console = yield* OperatorConsole;
  const domainMode = yield* promptDomainMode(base);
  if (domainMode === 'keep') {
    return {
      webDomain: base.webDomain,
      npmDomain: base.npmDomain,
      dockerDomain: base.dockerDomain,
      domainStage: base.domainStage,
    };
  }

  if (domainMode === 'workers_dev') {
    return {
      webDomain: undefined,
      npmDomain: undefined,
      dockerDomain: undefined,
      domainStage: undefined,
    };
  }

  const webDomain =
    (yield* console.promptText({
      message: 'Dashboard custom hostname (e.g. tarlane.example.com)',
      defaultValue: base.webDomain,
    })).trim() || undefined;
  const npmDomain =
    (yield* console.promptText({
      message: 'npm registry custom hostname (e.g. npm.tarlane.example.com)',
      defaultValue: base.npmDomain,
    })).trim() || undefined;
  const dockerDomain =
    (yield* console.promptText({
      message: 'Docker registry custom hostname (e.g. docker.tarlane.example.com)',
      defaultValue: base.dockerDomain,
    })).trim() || undefined;
  if (webDomain !== undefined) {
    for (const line of formatCallbackLines(webDomain)) {
      yield* console.writeOut(line);
    }
  }

  return { webDomain, npmDomain, dockerDomain, domainStage: stage };
});

/**
 * Answer to the login provider question: one to configure, or `keep` / `skip` to change nothing.
 */
type ProviderChoice = LoginProviderId | 'keep' | 'skip';

/**
 * Prompts for provider-specific client ID and issuer fields for the chosen login provider.
 */
const promptProviderConfig = Effect.fnUntraced(function* (
  provider: ProviderChoice,
  base: EffectiveSettings,
): Effect.fn.Return<ConfigFileInput, CliOperatorError, OperatorConsole> {
  const console = yield* OperatorConsole;
  if (provider === 'skip' || provider === 'keep') {
    return {};
  }

  if (provider === 'github') {
    const githubClientId =
      (yield* console.promptText({
        message: 'GitHub OAuth Client ID (GITHUB_CLIENT_ID)',
        defaultValue: base.githubClientId,
      })).trim() || undefined;
    return { githubClientId };
  }

  if (provider === 'google') {
    const googleClientId =
      (yield* console.promptText({
        message: 'Google OAuth Client ID (GOOGLE_CLIENT_ID)',
        defaultValue: base.googleClientId,
      })).trim() || undefined;
    return { googleClientId };
  }

  if (provider === 'okta') {
    const oktaIssuer =
      (yield* console.promptText({
        message: 'Okta OIDC Issuer URL (OKTA_ISSUER)',
        defaultValue: base.oktaIssuer,
      })).trim() || undefined;
    const oktaClientId =
      (yield* console.promptText({
        message: 'Okta OIDC Client ID (OKTA_CLIENT_ID)',
        defaultValue: base.oktaClientId,
      })).trim() || undefined;
    return { oktaIssuer, oktaClientId };
  }

  const auth0Issuer =
    (yield* console.promptText({
      message: 'Auth0 OIDC Issuer URL (AUTH0_ISSUER)',
      defaultValue: base.auth0Issuer,
    })).trim() || undefined;
  const auth0ClientId =
    (yield* console.promptText({
      message: 'Auth0 OIDC Client ID (AUTH0_CLIENT_ID)',
      defaultValue: base.auth0ClientId,
    })).trim() || undefined;
  return { auth0Issuer, auth0ClientId };
});

/**
 * Runs the interactive first-run or resume onboarding wizard and returns merged non-secret
 * settings.
 */
export const runInteractiveDeployWizard = Effect.fn('Cli.runInteractiveDeployWizard')(
  function* (params: {
    readonly stage: string;
    readonly baseSettings: EffectiveSettings;
    readonly isResume: boolean;
    readonly existingWebUrl?: string | undefined;
  }) {
    const console = yield* OperatorConsole;
    let domains = {
      webDomain: params.baseSettings.webDomain,
      npmDomain: params.baseSettings.npmDomain,
      dockerDomain: params.baseSettings.dockerDomain,
      domainStage: params.baseSettings.domainStage,
    };

    if (!params.isResume) {
      domains = yield* promptDomainSetup(params.stage, params.baseSettings);
    } else if (params.existingWebUrl !== undefined) {
      for (const line of formatCallbackLines(params.existingWebUrl)) {
        yield* console.writeOut(line);
      }
    }

    const adminEmailInput = (yield* console.promptText({
      message: 'First administrator email address (used only when no users exist)',
      defaultValue: params.baseSettings.adminEmail,
    })).trim();
    const adminEmail =
      adminEmailInput.length > 0 ? adminEmailInput : params.baseSettings.adminEmail;

    const choices: Array<{ readonly title: string; readonly value: ProviderChoice }> = [
      { title: 'GitHub OAuth App', value: 'github' },
      { title: 'Google OAuth Web Application', value: 'google' },
      { title: 'Okta OIDC Web Application', value: 'okta' },
      { title: 'Auth0 Regular Web Application', value: 'auth0' },
    ];
    const configured = enabledLoginProviders(params.baseSettings);
    if (configured.length > 0) {
      choices.unshift({
        title: `Keep the current login providers (${configured.join(', ')})`,
        value: 'keep',
      });
    } else if (domains.webDomain === undefined && !params.isResume) {
      choices.push({
        title: 'Configure after initial workers.dev deploy (two-step)',
        value: 'skip',
      });
    }

    const providerChoice = yield* console.promptSelect<ProviderChoice>({
      message: params.isResume
        ? 'Select dashboard login provider to configure'
        : 'Configure a dashboard login provider now?',
      choices,
    });
    const providerEdits = yield* promptProviderConfig(providerChoice, params.baseSettings);
    const patch: ConfigFileInput = {
      webDomain: domains.webDomain ?? null,
      npmDomain: domains.npmDomain ?? null,
      dockerDomain: domains.dockerDomain ?? null,
      domainStage: domains.domainStage ?? null,
      adminEmail: adminEmail ?? null,
      ...providerEdits,
    };
    return mergeEffectiveSettings(params.baseSettings, patch);
  },
);
