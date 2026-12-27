import { describe, expect, it } from '@effect/vitest';
import { Effect, FileSystem, Layer, Path } from 'effect';

import { LocalFileStore } from './local-files.ts';

/**
 * Reads a configuration file with the given text through the live file store.
 */
const readConfig = Effect.fnUntraced(
  function* (_contents: string) {
    const files = yield* LocalFileStore;
    return yield* files.readConfigFile('tarlane.json');
  },
  (effect, contents) =>
    effect.pipe(
      Effect.provide(
        LocalFileStore.layerLive.pipe(
          Layer.provide([
            FileSystem.layerNoop({ readFileString: () => Effect.succeed(contents) }),
            Path.layer,
          ]),
        ),
      ),
    ),
);

describe('configuration files', () => {
  it.effect('accepts settings whose names only look like secrets', () =>
    Effect.gen(function* () {
      const config = yield* readConfig(
        '{"oktaTokenAuthMethod":"client_secret_post","auth0TokenAuthMethod":null,' +
          '"oktaUniversalLogoutRevokeRegistryTokens":true,' +
          '"enabledOptionalSecrets":["ANALYTICS_API_TOKEN"],' +
          '"disabledOptionalSecrets":["NPM_SIGNING_PRIVATE_KEY"]}',
      );
      expect(config).toEqual({
        oktaTokenAuthMethod: 'client_secret_post',
        auth0TokenAuthMethod: null,
        oktaUniversalLogoutRevokeRegistryTokens: true,
        enabledOptionalSecrets: ['ANALYTICS_API_TOKEN'],
        disabledOptionalSecrets: ['NPM_SIGNING_PRIVATE_KEY'],
      });
    }),
  );

  it.effect.each([
    'githubClientSecret',
    'ANALYTICS_API_TOKEN',
    'npmSigningPrivateKey',
    'adminPassword',
    'oktaToken',
    'OKTATOKENAUTHMETHOD',
    'oktaTokenAuthMethodToken',
  ])('rejects the secret-like field %s without printing its value', (key) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(readConfig(`{"${key}":"canary-value"}`));
      expect(error.message).toContain(`forbidden secret field(s): ${key}`);
      expect(`${error.message} ${error.guidance}`).not.toContain('canary-value');
    }),
  );

  it.effect.each([
    '{"oktaTokenAuthMethod":"canary-value"}',
    '{"oktaUniversalLogoutRevokeRegistryTokens":"canary-value"}',
    '{"disabledOptionalSecrets":["canary-value"]}',
  ])('rejects a credential stored in an allowed field: %s', (contents) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(readConfig(contents));
      expect(error.message).toContain('failed schema validation');
      expect(error.message).not.toContain('canary-value');
    }),
  );
});
