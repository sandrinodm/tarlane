import { testEnv } from '@/test/runtime.ts';
import { describe, expect, it } from '@effect/vitest';
import { Effect, Option, Redacted } from 'effect';
import { format } from 'node:util';

import { WebConfig, parseWebConfig } from './config.server.ts';

describe('web config', () => {
  it('holds every client secret and the session secret as Redacted, so they never serialize', () => {
    const config = parseWebConfig({
      ...testEnv,
      SESSION_SECRET: 'session-secret-value-0123456789abcdef',
      GOOGLE_CLIENT_ID: 'google-id',
      GOOGLE_CLIENT_SECRET: 'google-secret-value',
      GITHUB_CLIENT_ID: 'github-id',
      GITHUB_CLIENT_SECRET: 'github-secret-value',
      OKTA_ISSUER: 'https://example.okta.com',
      OKTA_CLIENT_ID: 'okta-id',
      OKTA_CLIENT_SECRET: 'okta-secret-value',
      AUTH0_ISSUER: 'https://tenant.auth0.com',
      AUTH0_CLIENT_ID: 'auth0-id',
      AUTH0_CLIENT_SECRET: 'auth0-secret-value',
    });
    const secrets = [
      Option.getOrThrow(config.google).clientSecret,
      Option.getOrThrow(config.github).clientSecret,
      Option.getOrThrow(config.okta).clientSecret,
      Option.getOrThrow(config.auth0).clientSecret,
      config.session.secret,
    ];
    expect(secrets.map((secret) => Redacted.isRedacted(secret))).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    const printed = secrets
      .map((secret) => `${JSON.stringify(secret)} ${format('%s', secret)}`)
      .join(' ');
    for (const value of [
      'google-secret',
      'github-secret',
      'okta-secret',
      'auth0-secret',
      'session-secret',
    ]) {
      expect(printed).not.toContain(value);
    }

    expect(secrets.map((secret) => Redacted.value(secret))).toEqual([
      'google-secret-value',
      'github-secret-value',
      'okta-secret-value',
      'auth0-secret-value',
      'session-secret-value-0123456789abcdef',
    ]);
  });

  it('reads a complete environment', () => {
    const config = parseWebConfig({
      ...testEnv,
      DOCKER_REGISTRY_PUBLIC_URL: ' https://docker.example.com ',
      DOCKER_ENABLE_DELETE: 'true',
      SESSION_SECRET: 's'.repeat(40),
      SESSION_IDLE_LIFETIME_SECONDS: '900',
      SESSION_ABSOLUTE_LIFETIME_SECONDS: '7200',
      GOOGLE_CLIENT_ID: 'google-id',
      GOOGLE_CLIENT_SECRET: 'google-secret',
      GITHUB_CLIENT_ID: 'github-id',
      GITHUB_CLIENT_SECRET: 'github-secret',
      OKTA_ISSUER: 'https://example.okta.com/',
      OKTA_CLIENT_ID: 'okta-id',
      OKTA_CLIENT_SECRET: 'okta-secret',
      AUTH0_ISSUER: 'https://tenant.auth0.com',
      AUTH0_CLIENT_ID: 'auth0-id',
      AUTH0_CLIENT_SECRET: 'auth0-secret',
      AUTH0_BACKCHANNEL_LOGOUT_ENABLED: ' TRUE ',
      OKTA_UNIVERSAL_LOGOUT_ENABLED: 'false',
      OKTA_UNIVERSAL_LOGOUT_ISSUER: 'https://example.okta.com',
      CLOUDFLARE_ACCOUNT_ID: 'account',
      ANALYTICS_API_TOKEN: 'analytics-token',
      DOWNLOADS_DATASET: 'dataset',
      TRUSTED_PUBLISHING_GITHUB_TOKEN: 'ghp_token',
    });
    expect(config.appPublicUrl).toBe('https://app.example.com');
    expect(config.npmRegistryPublicUrl).toEqual(Option.some('https://registry.example.com'));
    expect(config.dockerRegistryPublicUrl).toEqual(Option.some('https://docker.example.com'));
    expect(config.dockerDeleteEnabled).toBe(true);
    expect(config.oidcAudience).toBe('npm:registry.example.com');
    expect(Redacted.value(config.session.secret)).toBe('s'.repeat(40));
    expect(config.session).toMatchObject({
      idleLifetimeSeconds: 900,
      absoluteLifetimeSeconds: 7200,
    });
    expect(Option.map(config.google, (google) => google.clientId)).toEqual(
      Option.some('google-id'),
    );
    expect(Option.map(config.github, (github) => Redacted.value(github.clientSecret))).toEqual(
      Option.some('github-secret'),
    );
    expect(Option.map(config.okta, (okta) => okta.issuer)).toEqual(
      Option.some('https://example.okta.com'),
    );
    expect(Option.map(config.auth0, (auth0) => auth0.issuer)).toEqual(
      Option.some('https://tenant.auth0.com/'),
    );
    expect(config.idpLogout).toEqual({
      auth0BackchannelEnabled: true,
      oktaUniversalLogoutEnabled: false,
      oktaUniversalLogoutIssuer: Option.some('https://example.okta.com'),
      oktaRevokeRegistryTokens: false,
    });
    expect(Option.map(config.analytics, (analytics) => Redacted.value(analytics.apiToken))).toEqual(
      Option.some('analytics-token'),
    );
    expect(Option.map(config.trustedPublishing.githubToken, Redacted.value)).toEqual(
      Option.some('ghp_token'),
    );
    expect(config.trustedPublishing.gitlabToken).toEqual(Option.none());
  });

  it('treats blank optional values as unset', () => {
    const config = parseWebConfig({
      ...testEnv,
      NPM_REGISTRY_PUBLIC_URL: '   ',
      DOCKER_REGISTRY_PUBLIC_URL: '',
      OKTA_UNIVERSAL_LOGOUT_ISSUER: ' ',
      TRUSTED_PUBLISHING_GITHUB_TOKEN: '  ',
    });
    expect(config.npmRegistryPublicUrl).toEqual(Option.none());
    expect(config.dockerRegistryPublicUrl).toEqual(Option.none());
    expect(config.idpLogout.oktaUniversalLogoutIssuer).toEqual(Option.none());
    expect(config.trustedPublishing.githubToken).toEqual(Option.none());
    expect(config.dockerDeleteEnabled).toBe(false);
  });

  it('falls back to one hour when the session lifetimes are invalid', () => {
    const config = parseWebConfig({
      ...testEnv,
      SESSION_IDLE_LIFETIME_SECONDS: 'soon',
      SESSION_ABSOLUTE_LIFETIME_SECONDS: '-5',
    });
    expect(config.session).toMatchObject({
      idleLifetimeSeconds: 3600,
      absoluteLifetimeSeconds: 3600,
    });
  });

  it('leaves a provider unset unless both its id and secret are set', () => {
    const config = parseWebConfig({
      ...testEnv,
      GOOGLE_CLIENT_ID: 'google-id',
      GOOGLE_CLIENT_SECRET: '  ',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: 'github-secret',
      OKTA_ISSUER: 'https://example.okta.com',
      OKTA_CLIENT_ID: 'okta-id',
      OKTA_CLIENT_SECRET: '',
      AUTH0_ISSUER: 'http://tenant.auth0.com',
      AUTH0_CLIENT_ID: 'auth0-id',
      AUTH0_CLIENT_SECRET: 'auth0-secret',
    });
    expect(config.google).toEqual(Option.none());
    expect(config.github).toEqual(Option.none());
    expect(config.okta).toEqual(Option.none());
    expect(config.auth0).toEqual(Option.none());
    expect(config.analytics).toEqual(Option.none());
  });

  it('does not reveal secrets when the config is printed', () => {
    const config = parseWebConfig({
      ...testEnv,
      SESSION_SECRET: 'super-secret-session-key-0123456789',
    });
    expect(format('%s', config.session.secret)).not.toContain('super-secret');
    expect(JSON.stringify(config.session.secret)).not.toContain('super-secret');
  });

  it.effect(
    'accepts a short session secret when the layer is built, leaving the length check to the session',
    () =>
      Effect.gen(function* () {
        const config = yield* WebConfig;
        expect(Redacted.value(config.session.secret)).toBe('short');
      }).pipe(Effect.provide(WebConfig.layerFromEnv({ ...testEnv, SESSION_SECRET: 'short' }))),
  );
});
