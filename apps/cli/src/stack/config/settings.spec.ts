import { describe, expect, it } from '@effect/vitest';
import { issuerCases } from '@tarlane/workers/test/issuer-cases';
import { ConfigProvider, Effect, Exit, Layer, Logger } from 'effect';

import { deploySettings, settingsForStage } from './settings.ts';

/**
 * Loads the deployment settings from the given variables.
 */
function loadSettings(env: Record<string, string>, stage?: string) {
  return Effect.exit(
    (stage === undefined ? deploySettings : settingsForStage(stage)).pipe(
      Effect.provide(
        Layer.mergeAll(ConfigProvider.layer(ConfigProvider.fromUnknown(env)), Logger.layer([])),
      ),
    ),
  );
}

/**
 * Loads the deployment settings and collects the warnings they log.
 */
const loadWithWarnings = Effect.fnUntraced(function* (env: Record<string, string>) {
  const messages: Array<string> = [];
  const exit = yield* Effect.exit(
    deploySettings.pipe(
      Effect.provide(
        Layer.mergeAll(
          ConfigProvider.layer(ConfigProvider.fromUnknown(env)),
          Logger.layer([Logger.make(({ message }) => messages.push(String(message)))]),
        ),
      ),
    ),
  );
  return { exit, text: messages.join(' ') };
});

/**
 * Loads the deployment settings and returns only the joined warning text.
 */
function loadWarningText(env: Record<string, string>) {
  return loadWithWarnings(env).pipe(Effect.map(({ text }) => text));
}

describe('deploySettings', () => {
  const github = { GITHUB_CLIENT_ID: 'gh', GITHUB_CLIENT_SECRET: 'secret' };

  it.effect('validates and normalizes the shared Worker log threshold', () =>
    Effect.gen(function* () {
      const defaults = yield* loadSettings({});
      const configured = yield* loadSettings({ LOG_LEVEL: ' WARN ' });
      expect(Exit.isSuccess(defaults) && defaults.value.logLevel).toBe('info');
      expect(Exit.isSuccess(configured) && configured.value.logLevel).toBe('warn');
      expect(Exit.isFailure(yield* loadSettings({ LOG_LEVEL: 'verbose' }))).toBe(true);
    }),
  );

  it.effect('binds custom domains to one stage before deployment', () =>
    Effect.gen(function* () {
      const domains = { TARLANE_NPM_DOMAIN: 'registry.example.com' };
      expect(Exit.isSuccess(yield* loadSettings({}, 'preview'))).toBe(true);
      expect(Exit.isSuccess(yield* loadSettings(domains, 'prod'))).toBe(true);
      expect(
        Exit.isSuccess(yield* loadSettings({ ...domains, TARLANE_DOMAIN_STAGE: '  ' }, 'prod')),
      ).toBe(true);
      expect(Exit.isFailure(yield* loadSettings(domains, 'preview'))).toBe(true);
      const preview = {
        TARLANE_DOMAIN_STAGE: 'preview',
        TARLANE_WEB_DOMAIN: 'preview.example.com',
      };
      expect(Exit.isSuccess(yield* loadSettings(preview, 'preview'))).toBe(true);
      expect(Exit.isFailure(yield* loadSettings(preview, 'prod'))).toBe(true);
    }),
  );

  it.effect('normalizes domain settings and keeps generated URLs optional', () =>
    Effect.gen(function* () {
      const exit = yield* loadSettings({
        TARLANE_WEB_DOMAIN: ' HTTPS://Ui.Example.com./ ',
        TARLANE_NPM_DOMAIN: ' ',
      });
      expect(Exit.isSuccess(exit) && exit.value).toMatchObject({
        webDomain: 'ui.example.com',
        npmDomain: undefined,
        dockerDomain: undefined,
      });
    }),
  );

  it.effect.each([
    'https://',
    'registry.example/path',
    'a:private@example.com',
    'test.example:8080',
    'a..b',
    '127.0.0.1',
    '-test.example',
    'a.example#private',
    'a.example?private',
    'a.example..',
    'a'.repeat(64) + '.com',
  ])('rejects invalid Worker host %s', (host) =>
    Effect.gen(function* () {
      const exit = yield* loadSettings({ TARLANE_DOCKER_DOMAIN: host });
      const error = String(Exit.isFailure(exit) ? exit.cause : '');
      expect(error).toContain('TARLANE_DOCKER_DOMAIN');
      expect(error).not.toContain('private');
    }),
  );

  it.effect('checks for collisions after normalizing Worker domains', () =>
    Effect.gen(function* () {
      const exit = yield* loadSettings({
        TARLANE_WEB_DOMAIN: 'ui.example.com',
        TARLANE_NPM_DOMAIN: 'https://UI.example.com/',
      });
      expect(String(Exit.isFailure(exit) ? exit.cause : '')).toContain('must be distinct');
    }),
  );

  it.effect.each(['GOOGLE', 'GITHUB'])(
    'requires the %s client secret before provisioning',
    (provider) =>
      Effect.gen(function* () {
        const exit = yield* loadSettings({
          [`${provider}_CLIENT_ID`]: 'client',
          [`${provider}_CLIENT_SECRET`]: '  ',
        });
        expect(String(Exit.isFailure(exit) ? exit.cause : '')).toContain(
          `${provider}_CLIENT_SECRET`,
        );
      }),
  );

  it.effect('omits credentials in issuer errors', () =>
    Effect.gen(function* () {
      const exit = yield* loadSettings({
        OKTA_ISSUER: 'https://user:private@example.com',
        OKTA_CLIENT_ID: 'id',
        OKTA_CLIENT_SECRET: 'secret',
      });
      const error = String(Exit.isFailure(exit) ? exit.cause : '');
      expect(error).toContain('OKTA_ISSUER');
      expect(error).not.toContain('private');
    }),
  );

  it.effect('normalizes a valid admin email', () =>
    Effect.gen(function* () {
      const exit = yield* loadSettings({
        TARLANE_ADMIN_EMAIL: ' Admin@Example.com ',
        ...github,
      });
      expect(Exit.isSuccess(exit) && exit.value.adminEmail).toBe('admin@example.com');
    }),
  );

  it.effect('reports an invalid admin email as a config error naming the variable', () =>
    Effect.gen(function* () {
      const exit = yield* loadSettings({
        TARLANE_ADMIN_EMAIL: 'not-an-email',
        ...github,
      });
      expect(Exit.isFailure(exit)).toBe(true);
      const error = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined;
      expect(error?._tag).toBe('Fail');
      const failure = error?._tag === 'Fail' ? error.error : undefined;
      expect(failure).toMatchObject({ _tag: 'ConfigError' });
      expect(String(failure)).toContain('TARLANE_ADMIN_EMAIL');
    }),
  );

  it.effect('leaves optional session, mode, and token settings at their defaults', () =>
    Effect.gen(function* () {
      const exit = yield* loadSettings(github);
      expect(Exit.isSuccess(exit) && exit.value).toMatchObject({
        sessionIdleLifetimeSeconds: undefined,
        sessionAbsoluteLifetimeSeconds: undefined,
        privateNotFoundMode: 'hide',
        trustedPublishingGithubTokenConfigured: false,
        trustedPublishingGitlabTokenConfigured: false,
      });
    }),
  );

  it.effect('parses session lifetimes, private mode, and trusted publishing tokens', () =>
    Effect.gen(function* () {
      const exit = yield* loadSettings({
        ...github,
        SESSION_IDLE_LIFETIME_SECONDS: '600',
        SESSION_ABSOLUTE_LIFETIME_SECONDS: '7200',
        PRIVATE_NOT_FOUND_MODE: 'reveal',
        TRUSTED_PUBLISHING_GITHUB_TOKEN: 'ghp_x',
        TRUSTED_PUBLISHING_GITLAB_TOKEN: 'glpat_x',
      });
      expect(Exit.isSuccess(exit) && exit.value).toMatchObject({
        sessionIdleLifetimeSeconds: 600,
        sessionAbsoluteLifetimeSeconds: 7200,
        privateNotFoundMode: 'reveal',
        trustedPublishingGithubTokenConfigured: true,
        trustedPublishingGitlabTokenConfigured: true,
      });
    }),
  );

  it.effect.each([
    ['SESSION_IDLE_LIFETIME_SECONDS', 'abc'],
    ['SESSION_IDLE_LIFETIME_SECONDS', '0'],
    ['SESSION_ABSOLUTE_LIFETIME_SECONDS', '-5'],
    ['SESSION_ABSOLUTE_LIFETIME_SECONDS', '1.5'],
    ['PRIVATE_NOT_FOUND_MODE', 'maybe'],
  ] satisfies Array<[string, string]>)('rejects %s=%s as a config error', ([name, value]) =>
    Effect.gen(function* () {
      const exit = yield* loadSettings({ ...github, [name]: value });
      expect(Exit.isFailure(exit)).toBe(true);
      expect(String(Exit.isFailure(exit) ? exit.cause : '')).toContain(name);
    }),
  );

  it.effect('rejects an idle lifetime longer than the absolute lifetime', () =>
    Effect.gen(function* () {
      const exit = yield* loadSettings({
        ...github,
        SESSION_IDLE_LIFETIME_SECONDS: '7200',
        SESSION_ABSOLUTE_LIFETIME_SECONDS: '600',
      });
      expect(Exit.isFailure(exit)).toBe(true);
      expect(String(Exit.isFailure(exit) ? exit.cause : '')).toContain(
        'SESSION_IDLE_LIFETIME_SECONDS',
      );
    }),
  );

  it.effect.each([
    ['SESSION_ABSOLUTE_LIFETIME_SECONDS', '1800', false],
    ['SESSION_IDLE_LIFETIME_SECONDS', '172800', false],
    ['SESSION_IDLE_LIFETIME_SECONDS', '600', true],
    ['SESSION_ABSOLUTE_LIFETIME_SECONDS', '172800', true],
  ] satisfies Array<[string, string, boolean]>)(
    'checks %s=%s against the dashboard default of the other lifetime (valid: %s)',
    ([name, value, valid]) =>
      Effect.gen(function* () {
        const exit = yield* loadSettings({ ...github, [name]: value });
        expect(Exit.isSuccess(exit)).toBe(valid);
      }),
  );

  it.effect('leaves Okta and Auth0 disabled by default', () =>
    Effect.gen(function* () {
      const exit = yield* loadSettings(github);
      expect(Exit.isSuccess(exit) && exit.value).toMatchObject({
        oktaIssuer: undefined,
        oktaClientId: undefined,
        auth0Issuer: undefined,
        auth0ClientId: undefined,
      });
    }),
  );

  it.effect.each(issuerCases)(
    'normalizes the issuer %j for Okta (%j) and Auth0 (%j)',
    ([issuer, okta, auth0]) =>
      Effect.gen(function* () {
        const oktaExit = yield* loadSettings({
          OKTA_ISSUER: issuer,
          OKTA_CLIENT_ID: 'okta-id',
          OKTA_CLIENT_SECRET: 's',
        });
        const auth0Exit = yield* loadSettings({
          AUTH0_ISSUER: issuer,
          AUTH0_CLIENT_ID: 'a0-id',
          AUTH0_CLIENT_SECRET: 's',
        });

        expect(Exit.isSuccess(oktaExit) ? oktaExit.value.oktaIssuer : null).toBe(okta);
        expect(Exit.isSuccess(oktaExit) ? oktaExit.value.oktaClientId : null).toBe(
          okta === null ? null : 'okta-id',
        );

        expect(Exit.isSuccess(auth0Exit) ? auth0Exit.value.auth0Issuer : null).toBe(auth0);
        expect(Exit.isSuccess(auth0Exit) ? auth0Exit.value.auth0ClientId : null).toBe(
          auth0 === null ? null : 'a0-id',
        );
      }),
  );

  it.effect.each([
    ['OKTA', { OKTA_ISSUER: 'example.okta.com', OKTA_CLIENT_SECRET: 's' }, 'OKTA_CLIENT_ID'],
    ['OKTA', { OKTA_CLIENT_ID: 'id', OKTA_CLIENT_SECRET: 's' }, 'OKTA_ISSUER'],
    ['AUTH0', { AUTH0_ISSUER: 'tenant.auth0.com', AUTH0_CLIENT_SECRET: 's' }, 'AUTH0_CLIENT_ID'],
    ['AUTH0', { AUTH0_CLIENT_ID: 'id', AUTH0_CLIENT_SECRET: 's' }, 'AUTH0_ISSUER'],
    [
      'OKTA',
      { OKTA_ISSUER: 'http://example.okta.com', OKTA_CLIENT_ID: 'id', OKTA_CLIENT_SECRET: 's' },
      'https',
    ],
    [
      'AUTH0',
      { AUTH0_ISSUER: 'ftp://t.auth0.com', AUTH0_CLIENT_ID: 'id', AUTH0_CLIENT_SECRET: 's' },
      'https',
    ],
    ['OKTA', { OKTA_ISSUER: 'example.okta.com', OKTA_CLIENT_ID: 'id' }, 'OKTA_CLIENT_SECRET'],
    ['AUTH0', { AUTH0_ISSUER: 'tenant.auth0.com', AUTH0_CLIENT_ID: 'id' }, 'AUTH0_CLIENT_SECRET'],
  ] satisfies Array<[string, Record<string, string>, string]>)(
    'rejects incomplete or insecure %s settings as a config error',
    ([_provider, env, mention]) =>
      Effect.gen(function* () {
        const exit = yield* loadSettings(env);
        expect(Exit.isFailure(exit)).toBe(true);
        const error = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined;
        const failure = error?._tag === 'Fail' ? error.error : undefined;
        expect(failure).toMatchObject({ _tag: 'ConfigError' });
        expect(String(failure)).toContain(mention);
      }),
  );

  it.effect('counts Okta and Auth0 as login providers without warning', () =>
    Effect.gen(function* () {
      const { exit, text } = yield* loadWithWarnings({
        OKTA_ISSUER: 'example.okta.com',
        OKTA_CLIENT_ID: 'id',
        OKTA_CLIENT_SECRET: 's',
      });
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(text).not.toContain('No login provider');
    }),
  );

  it.effect('mentions Okta and Auth0 in the no-provider warning', () =>
    Effect.gen(function* () {
      const { text } = yield* loadWithWarnings({});
      expect(text).toContain('OKTA_ISSUER');
      expect(text).toContain('AUTH0_ISSUER');
    }),
  );

  it.effect('reads the token auth method overrides and leaves them unset by default', () =>
    Effect.gen(function* () {
      const unset = yield* loadSettings(github);
      expect(Exit.isSuccess(unset) && unset.value).toMatchObject({
        oktaTokenAuthMethod: undefined,
        auth0TokenAuthMethod: undefined,
        auth0AllowedConnections: undefined,
      });

      const set = yield* loadSettings({
        ...github,
        OKTA_TOKEN_AUTH_METHOD: 'client_secret_post',
        AUTH0_TOKEN_AUTH_METHOD: 'client_secret_basic',
      });
      expect(Exit.isSuccess(set) && set.value).toMatchObject({
        oktaTokenAuthMethod: 'client_secret_post',
        auth0TokenAuthMethod: 'client_secret_basic',
      });
    }),
  );

  it.effect.each(['OKTA_TOKEN_AUTH_METHOD', 'AUTH0_TOKEN_AUTH_METHOD'])(
    'rejects an unsupported %s',
    (name) =>
      Effect.gen(function* () {
        const exit = yield* loadSettings({ ...github, [name]: 'private_key_jwt' });
        expect(Exit.isFailure(exit)).toBe(true);
        expect(String(Exit.isFailure(exit) ? exit.cause : '')).toContain(name);
      }),
  );

  it.effect('normalizes AUTH0_ALLOWED_CONNECTIONS into lowercase tokens', () =>
    Effect.gen(function* () {
      const exit = yield* loadSettings({
        ...github,
        AUTH0_ALLOWED_CONNECTIONS: ' Auth0, samlp ,google-oauth2',
      });
      expect(Exit.isSuccess(exit) && exit.value.auth0AllowedConnections).toEqual([
        'auth0',
        'samlp',
        'google-oauth2',
      ]);
    }),
  );

  it.effect.each(['auth0,', ',auth0', 'auth0,,samlp', 'auth0|x', 'auth 0', 'auth_0'])(
    'rejects AUTH0_ALLOWED_CONNECTIONS=%j',
    (value) =>
      Effect.gen(function* () {
        const exit = yield* loadSettings({ ...github, AUTH0_ALLOWED_CONNECTIONS: value });
        expect(Exit.isFailure(exit)).toBe(true);
        expect(String(Exit.isFailure(exit) ? exit.cause : '')).toContain(
          'AUTH0_ALLOWED_CONNECTIONS',
        );
      }),
  );

  it.effect('warns when Auth0 is enabled without AUTH0_ALLOWED_CONNECTIONS', () =>
    Effect.gen(function* () {
      const auth0 = {
        AUTH0_ISSUER: 'tenant.auth0.com',
        AUTH0_CLIENT_ID: 'id',
        AUTH0_CLIENT_SECRET: 's',
      };
      expect(yield* loadWarningText(auth0)).toContain('AUTH0_ALLOWED_CONNECTIONS');
      expect(
        yield* loadWarningText({ ...auth0, AUTH0_ALLOWED_CONNECTIONS: 'auth0' }),
      ).not.toContain('AUTH0_ALLOWED_CONNECTIONS');
      expect(yield* loadWarningText(github)).not.toContain('AUTH0_ALLOWED_CONNECTIONS');
    }),
  );

  it.effect('warns when ANALYTICS_API_TOKEN is set without CLOUDFLARE_ACCOUNT_ID', () =>
    Effect.gen(function* () {
      const token = { ...github, ANALYTICS_API_TOKEN: 'private-token' };
      const { exit, text } = yield* loadWithWarnings(token);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(text).toContain('ANALYTICS_API_TOKEN is set without CLOUDFLARE_ACCOUNT_ID');
      expect(text).not.toContain('private-token');
      expect(yield* loadWarningText({ ...token, CLOUDFLARE_ACCOUNT_ID: 'account' })).not.toContain(
        'ANALYTICS_API_TOKEN',
      );
      expect(yield* loadWarningText({ ...github, CLOUDFLARE_ACCOUNT_ID: 'account' })).not.toContain(
        'ANALYTICS_API_TOKEN',
      );
    }),
  );

  describe('identity provider logout', () => {
    const okta = { OKTA_ISSUER: 'example.okta.com', OKTA_CLIENT_ID: 'id', OKTA_CLIENT_SECRET: 's' };

    it.effect('defaults every logout setting to off', () =>
      Effect.gen(function* () {
        const exit = yield* loadSettings(github);
        expect(Exit.isSuccess(exit) && exit.value).toMatchObject({
          auth0BackchannelLogoutEnabled: false,
          oktaUniversalLogoutEnabled: false,
          oktaUniversalLogoutIssuer: undefined,
          oktaUniversalLogoutRevokeRegistryTokens: false,
        });
      }),
    );

    it.effect('reads the logout settings and normalizes the Universal Logout issuer', () =>
      Effect.gen(function* () {
        const exit = yield* loadSettings({
          ...okta,
          AUTH0_BACKCHANNEL_LOGOUT_ENABLED: 'true',
          OKTA_UNIVERSAL_LOGOUT_ENABLED: 'true',
          OKTA_UNIVERSAL_LOGOUT_ISSUER: 'Other.okta.com/',
          OKTA_UNIVERSAL_LOGOUT_REVOKE_REGISTRY_TOKENS: 'true',
        });
        expect(Exit.isSuccess(exit) && exit.value).toMatchObject({
          auth0BackchannelLogoutEnabled: true,
          oktaUniversalLogoutEnabled: true,
          oktaUniversalLogoutIssuer: 'https://other.okta.com',
          oktaUniversalLogoutRevokeRegistryTokens: true,
        });
      }),
    );

    it.effect.each([
      'http://example.okta.com',
      'https://example.okta.com?x=1',
      'https://user@example.okta.com',
    ])('rejects OKTA_UNIVERSAL_LOGOUT_ISSUER=%j', (value) =>
      Effect.gen(function* () {
        const exit = yield* loadSettings({ ...okta, OKTA_UNIVERSAL_LOGOUT_ISSUER: value });
        expect(Exit.isFailure(exit)).toBe(true);
        expect(String(Exit.isFailure(exit) ? exit.cause : '')).toContain(
          'OKTA_UNIVERSAL_LOGOUT_ISSUER',
        );
      }),
    );

    it.effect('warns when a logout flag is set without its provider', () =>
      Effect.gen(function* () {
        const { exit, text } = yield* loadWithWarnings({
          ...github,
          AUTH0_BACKCHANNEL_LOGOUT_ENABLED: 'true',
          OKTA_UNIVERSAL_LOGOUT_ENABLED: 'true',
        });
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(text).toContain(
          'AUTH0_BACKCHANNEL_LOGOUT_ENABLED is set but Auth0 login is not configured',
        );
        expect(text).toContain(
          'OKTA_UNIVERSAL_LOGOUT_ENABLED is set but Okta login is not configured',
        );
      }),
    );

    it.effect('does not warn when the providers are configured', () =>
      Effect.gen(function* () {
        const { text } = yield* loadWithWarnings({
          ...okta,
          AUTH0_ISSUER: 'tenant.auth0.com',
          AUTH0_CLIENT_ID: 'a',
          AUTH0_CLIENT_SECRET: 's',
          AUTH0_ALLOWED_CONNECTIONS: 'auth0',
          AUTH0_BACKCHANNEL_LOGOUT_ENABLED: 'true',
          OKTA_UNIVERSAL_LOGOUT_ENABLED: 'true',
        });
        expect(text).not.toContain('is set but');
      }),
    );

    it.effect('warns when Universal Logout options are set without the enable flag', () =>
      Effect.gen(function* () {
        const { text } = yield* loadWithWarnings({
          ...okta,
          OKTA_UNIVERSAL_LOGOUT_REVOKE_REGISTRY_TOKENS: 'true',
        });
        expect(text).toContain('without OKTA_UNIVERSAL_LOGOUT_ENABLED=true');
      }),
    );
  });

  it.effect(
    'defaults the absolute session lifetime to one hour so the idle default is accepted',
    () =>
      Effect.gen(function* () {
        const exit = yield* loadSettings({
          ...github,
          SESSION_IDLE_LIFETIME_SECONDS: '3600',
        });
        const tooLong = yield* loadSettings({
          ...github,
          SESSION_IDLE_LIFETIME_SECONDS: '3601',
        });

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(Exit.isFailure(tooLong)).toBe(true);
      }),
  );
});
