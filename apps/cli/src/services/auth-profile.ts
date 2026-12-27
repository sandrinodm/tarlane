import type { ProviderConfig } from 'alchemy/Auth/Profile';

import * as Cloudflare from '@alchemy.run/cloudflare';
import { CloudflareAuth as CloudflareAuthProvider } from '@alchemy.run/cloudflare/Auth/AuthProvider';
import * as CloudflareCredentials from '@alchemy.run/cloudflare/Credentials';
import * as Alchemist from 'alchemy/Alchemist';
import { getAuthProvider } from 'alchemy/Auth/AuthProvider';
import { CredentialsStoreLive } from 'alchemy/Auth/Credentials';
import {
  ProfileStore,
  ProfileStoreLive,
  SuppressMissingProviderConfig,
} from 'alchemy/Auth/Profile';
import { AuthProviders, AuthProvidersLive } from 'alchemy/Auth/Registry';
import * as Interaction from 'alchemy/Interaction';
import { PlatformServices } from 'alchemy/Util/PlatformServices';
import { Config, ConfigProvider, Effect, Layer, Logger, Option, Redacted } from 'effect';
import { MinimumLogLevel } from 'effect/References';

import { CliOperatorError, inspectErrorCause } from '../errors.ts';
import { makeAlchemyDir } from './alchemy-dir.ts';

/**
 * Canonical Alchemy provider name for Cloudflare profile entries.
 */
const CLOUDFLARE_PROVIDER_NAME = 'Cloudflare';

/**
 * Supported HTTP authentication header shapes returned for Cloudflare API requests.
 */
export type CloudflareAuthHeaders =
  | { readonly Authorization: string }
  | { readonly 'X-Auth-Key': string; readonly 'X-Auth-Email': string };

/**
 * Isolated non-interactive provider environment map passed to Alchemy's Cloudflare state,
 * bootstrap, and plan layers.
 */
export interface CloudflareProviderEnv {
  /**
   * Disables interactive Alchemy state-store auto-provisioning on read paths.
   */
  readonly CI: 'true';

  /**
   * Verified target Cloudflare account ID.
   */
  readonly CLOUDFLARE_ACCOUNT_ID: string;

  /**
   * Optional pinned Alchemy profile name.
   */
  readonly ALCHEMY_PROFILE?: string | undefined;

  /**
   * Resolved API or OAuth bearer token when using token/OAuth authentication.
   */
  readonly CLOUDFLARE_API_TOKEN?: string | undefined;

  /**
   * Resolved global API key when using legacy key/email authentication.
   */
  readonly CLOUDFLARE_API_KEY?: string | undefined;

  /**
   * Account email paired with `CLOUDFLARE_API_KEY`.
   */
  readonly CLOUDFLARE_EMAIL?: string | undefined;
}

/**
 * Resolved Cloudflare credentials payload returned by `@alchemy.run/cloudflare/Credentials`.
 */
export type ResolvedAlchemyCloudflareCreds = Effect.Success<
  CloudflareCredentials.Credentials['Service']
>;

/**
 * Formats HTTP authentication headers from resolved Alchemy Cloudflare credentials.
 */
export function formatCredentialsHeaders(
  creds: ResolvedAlchemyCloudflareCreds,
): CloudflareAuthHeaders {
  if (creds.type === 'apiToken') {
    return { Authorization: `Bearer ${Redacted.value(creds.apiToken)}` };
  }

  if (creds.type === 'oauth') {
    return { Authorization: `Bearer ${Redacted.value(creds.accessToken)}` };
  }

  return {
    'X-Auth-Key': Redacted.value(creds.apiKey),
    'X-Auth-Email': creds.email,
  };
}

/**
 * Builds the pinned Cloudflare provider environment map for state, bootstrap, and plan calls.
 */
export function buildCloudflareProviderEnv(
  accountId: string,
  creds: ResolvedAlchemyCloudflareCreds,
  profileName: string | undefined,
): CloudflareProviderEnv {
  if (creds.type === 'apiToken') {
    return {
      CI: 'true',
      CLOUDFLARE_ACCOUNT_ID: accountId,
      ALCHEMY_PROFILE: profileName,
      CLOUDFLARE_API_TOKEN: Redacted.value(creds.apiToken),
    };
  }

  if (creds.type === 'oauth') {
    return {
      CI: 'true',
      CLOUDFLARE_ACCOUNT_ID: accountId,
      ALCHEMY_PROFILE: profileName,
      CLOUDFLARE_API_TOKEN: Redacted.value(creds.accessToken),
    };
  }

  return {
    CI: 'true',
    CLOUDFLARE_ACCOUNT_ID: accountId,
    ALCHEMY_PROFILE: profileName,
    CLOUDFLARE_API_KEY: Redacted.value(creds.apiKey),
    CLOUDFLARE_EMAIL: creds.email,
  };
}

/**
 * Converts a typed `CloudflareProviderEnv` into key/value entries omitting undefined keys for
 * `ConfigProvider.fromEnv`.
 */
export function toProviderEnvRecord(env: CloudflareProviderEnv) {
  const entries: Array<readonly [string, string]> = [
    ['CI', env.CI],
    ['CLOUDFLARE_ACCOUNT_ID', env.CLOUDFLARE_ACCOUNT_ID],
  ];
  if (env.ALCHEMY_PROFILE !== undefined) {
    entries.push(['ALCHEMY_PROFILE', env.ALCHEMY_PROFILE]);
  }

  if (env.CLOUDFLARE_API_TOKEN !== undefined) {
    entries.push(['CLOUDFLARE_API_TOKEN', env.CLOUDFLARE_API_TOKEN]);
  }

  if (env.CLOUDFLARE_API_KEY !== undefined) {
    entries.push(['CLOUDFLARE_API_KEY', env.CLOUDFLARE_API_KEY]);
  }

  if (env.CLOUDFLARE_EMAIL !== undefined) {
    entries.push(['CLOUDFLARE_EMAIL', env.CLOUDFLARE_EMAIL]);
  }

  return Object.fromEntries(entries);
}

/**
 * Silent, non-interactive Alchemist + Cloudflare auth layer for read-only profile resolution.
 */
function makeSilentAuthLayer(profileName: string, alchemyDir: string) {
  const pinnedConfig = ConfigProvider.layer(
    ConfigProvider.fromEnv({ env: { ALCHEMY_PROFILE: profileName, ALCHEMY_DIR: alchemyDir } }),
  );
  const base = Layer.mergeAll(
    Alchemist.layer().pipe(Layer.provide(pinnedConfig)),
    Interaction.layerNonInteractive({ json: true }),
    Logger.layer([]),
    Layer.succeed(MinimumLogLevel, 'None'),
    Layer.succeed(SuppressMissingProviderConfig, true),
    pinnedConfig,
  );
  const authBase = CloudflareAuthProvider.pipe(
    Layer.provideMerge(Layer.mergeAll(base, AuthProvidersLive)),
  );
  return Layer.mergeAll(CloudflareCredentials.fromAuthProvider(), Cloudflare.fromProfile()).pipe(
    Layer.provideMerge(authBase),
  );
}

/**
 * Resolves the active Alchemy profile name from `ProfileStore` without emitting Alchemist logs.
 */
export const readCurrentProfileName = Effect.fnUntraced(function* () {
  const envProfile = Option.getOrUndefined(
    yield* Config.String('ALCHEMY_PROFILE').pipe(
      Config.option,
      Effect.orElseSucceed(() => Option.none<string>()),
    ),
  )?.trim();
  if (envProfile && envProfile.length > 0) {
    return envProfile;
  }

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const pinnedConfig = ConfigProvider.layer(
        ConfigProvider.fromEnv({ env: { ALCHEMY_DIR: yield* makeAlchemyDir } }),
      );
      const ctx = yield* Layer.build(
        Layer.mergeAll(
          Alchemist.layer().pipe(Layer.provide(pinnedConfig)),
          Interaction.layerNonInteractive({ json: true }),
          Logger.layer([]),
          Layer.succeed(MinimumLogLevel, 'None'),
          Layer.succeed(SuppressMissingProviderConfig, true),
          pinnedConfig,
        ),
      );
      const selection = yield* Alchemist.Profile.current().pipe(Effect.provideContext(ctx));
      return selection.name;
    }),
  ).pipe(
    Effect.provideServiceEffect(Layer.CurrentMemoMap, Layer.makeMemoMap),
    Effect.orElseSucceed(() => 'default'),
  );
});

/**
 * Reads Cloudflare account and credentials for a specific pinned Alchemy profile, catching both
 * typed failures and `CredentialsUnavailable` defects from `@alchemy.run/cloudflare`.
 */
export const readPinnedProfileEnvironment = Effect.fnUntraced(function* (selectedProfile: string) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const ctx = yield* Layer.build(makeSilentAuthLayer(selectedProfile, yield* makeAlchemyDir));
      return yield* Effect.gen(function* () {
        const envService = yield* Cloudflare.CloudflareEnvironment;
        const envInfo = yield* envService;
        const credsService = yield* CloudflareCredentials.Credentials;
        const creds = yield* credsService;
        return { accountId: envInfo.accountId, creds };
      }).pipe(Effect.provideContext(ctx));
    }),
  ).pipe(
    Effect.provideServiceEffect(Layer.CurrentMemoMap, Layer.makeMemoMap),
    Effect.catchCause((cause) => {
      const inspected = inspectErrorCause(cause, 'not authenticated');
      return Effect.fail(
        inspected.operator ??
          new CliOperatorError({
            reason: 'auth_failed',
            message: `Cloudflare authentication failed for profile "${selectedProfile}": ${inspected.message}.`,
            guidance:
              'Authenticate interactively with `tarlane deploy` or `alchemy profile edit --add Cloudflare`, ' +
              'or export CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID (or pass --account <id>).',
          }),
      );
    }),
  );
});

/**
 * Builds an explicit error when `selectedProfile` already has a Cloudflare connection configured so
 * interactive sign-in never implicitly overwrites an existing profile connection.
 */
function alreadyConfiguredProfileError(selectedProfile: string): CliOperatorError {
  return new CliOperatorError({
    reason: 'auth_failed',
    message: `Alchemy profile "${selectedProfile}" already has a Cloudflare connection configured.`,
    guidance:
      `Run \`alchemy profile edit --profile ${selectedProfile} --reconfigure Cloudflare\` ` +
      `or \`alchemy profile refresh --profile ${selectedProfile} --provider Cloudflare\`, ` +
      'or choose a different profile with --profile <name>.',
  });
}

/**
 * Builds the isolated interactive Cloudflare auth layer backed solely by the pinned
 * `CloudflareAuthProvider`, `ProfileStore`, and supplied `Interaction` layer without invoking
 * `Alchemist.Profile.configure` or discovering project providers.
 */
function makeInteractiveCloudflareAuthLayer(
  selectedProfile: string,
  interactionLayer: Layer.Layer<Interaction.Interaction>,
) {
  const pinnedConfig = ConfigProvider.fromEnv({ env: { ALCHEMY_PROFILE: selectedProfile } });
  const base = Layer.mergeAll(
    Layer.mergeAll(ProfileStoreLive, CredentialsStoreLive).pipe(
      Layer.provideMerge(PlatformServices),
    ),
    interactionLayer,
    Layer.sync(AuthProviders, () => ({})),
    ConfigProvider.layer(pinnedConfig),
  );
  return CloudflareAuthProvider.pipe(Layer.provideMerge(base));
}

/**
 * Runs interactive Cloudflare profile configuration against the pinned `CloudflareAuthProvider` and
 * `ProfileStore` using the interactive terminal renderer (`Interaction.layer()` by default).
 *
 * Never imports caller code, discovers project providers, or overwrites an existing Cloudflare
 * connection in `selectedProfile`.
 */
export const configureInteractiveProfile = Effect.fnUntraced(function* (
  selectedProfile: string,
  interactionLayer: Layer.Layer<Interaction.Interaction> = Interaction.layer(),
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const ctx = yield* Layer.build(
        makeInteractiveCloudflareAuthLayer(selectedProfile, interactionLayer),
      );
      return yield* Effect.gen(function* () {
        const profiles = yield* ProfileStore;
        const provider = yield* getAuthProvider<ProviderConfig & { readonly method: string }>(
          CLOUDFLARE_PROVIDER_NAME,
        );
        const existing = yield* profiles.getProfile(selectedProfile);
        if (existing !== undefined && CLOUDFLARE_PROVIDER_NAME in existing.providers) {
          return yield* alreadyConfiguredProfileError(selectedProfile);
        }

        const config = yield* provider.configure(selectedProfile, undefined);
        const current = yield* profiles.getProfile(selectedProfile);
        if (current === undefined) {
          yield* profiles.createProfile(selectedProfile);
        } else if (CLOUDFLARE_PROVIDER_NAME in current.providers) {
          return yield* alreadyConfiguredProfileError(selectedProfile);
        }

        return yield* profiles.setProviderConfig(selectedProfile, CLOUDFLARE_PROVIDER_NAME, config);
      }).pipe(Effect.provideContext(ctx));
    }),
  ).pipe(
    Effect.provideServiceEffect(Layer.CurrentMemoMap, Layer.makeMemoMap),
    Effect.catchCause((cause) => {
      const inspected = inspectErrorCause(cause, 'cancelled or unauthorized');
      return Effect.fail(
        inspected.operator ??
          new CliOperatorError({
            reason: 'auth_failed',
            message: `Cloudflare profile authentication failed: ${inspected.message}.`,
          }),
      );
    }),
  );
});
