import { Config, Context, Effect, Layer, Option, Redacted } from 'effect';

import type { CloudflareProviderEnv } from './auth-profile.ts';
import type { OperatorConsoleShape } from './console.ts';

import { CliOperatorError } from '../errors.ts';
import { CLOUDFLARE_ACCOUNT_ID_PATTERN } from '../schemas.ts';
import {
  buildCloudflareProviderEnv,
  configureInteractiveProfile,
  formatCredentialsHeaders,
  readCurrentProfileName,
  readPinnedProfileEnvironment,
} from './auth-profile.ts';
import { OperatorConsole } from './console.ts';

export { toProviderEnvRecord } from './auth-profile.ts';
export type { CloudflareProviderEnv } from './auth-profile.ts';

/**
 * Verified Cloudflare authentication context and target account resolved before any operation.
 */
export interface ResolvedCloudflareTarget {
  /**
   * Verified Cloudflare account ID that owns or will own the stage.
   */
  readonly accountId: string;

  /**
   * How Cloudflare credentials were obtained.
   */
  readonly authMethod: 'profile' | 'api_token';

  /**
   * Active Alchemy profile name when using profile-based authentication.
   */
  readonly profileName: string | undefined;

  /**
   * HTTP authorization headers for Cloudflare REST API requests without exposing raw credentials.
   */
  readonly getAuthHeaders: Effect.Effect<Record<string, string>, CliOperatorError>;

  /**
   * Isolated non-interactive Cloudflare provider environment (`CI='true'`, verified account ID,
   * resolved credential, and optional profile name) used to drive state, bootstrap, and plan
   * calls.
   */
  readonly getCloudflareProviderEnv: Effect.Effect<CloudflareProviderEnv, CliOperatorError>;
}

/**
 * Options for resolving Cloudflare authentication and target account selection.
 */
interface ResolveAuthTargetOptions {
  /**
   * Explicit Cloudflare account ID requested via `--account` or config file.
   */
  readonly requestedAccountId?: string | undefined;

  /**
   * Explicit Alchemy profile name requested via `--profile` or config file.
   */
  readonly profile?: string | undefined;

  /**
   * Whether guided interactive authentication (session token prompt or browser OAuth profile flow)
   * is permitted when unauthenticated.
   */
  readonly interactive: boolean;
}

/**
 * Shape of the `CloudflareAuth` service.
 */
export interface CloudflareAuthShape {
  /**
   * Authenticates with Cloudflare via Alchemy's supported profile flow, interactive session token
   * prompt, or CI API token env vars.
   */
  readonly resolveTarget: (
    options: ResolveAuthTargetOptions,
  ) => Effect.Effect<ResolvedCloudflareTarget, CliOperatorError>;
}

/**
 * Validates that a Cloudflare account ID has the expected 32-character hexadecimal format.
 */
function assertValidAccountId(accountId: string): Effect.Effect<string, CliOperatorError> {
  const normalized = accountId.trim().toLowerCase();
  if (!CLOUDFLARE_ACCOUNT_ID_PATTERN.test(normalized)) {
    return Effect.fail(
      new CliOperatorError({
        reason: 'invalid_target',
        message: `Invalid Cloudflare account ID "${accountId}". Expected a 32-character hex ID.`,
      }),
    );
  }

  return Effect.succeed(normalized);
}

/**
 * Resolves explicit CI API-token credentials from environment variables or interactive session
 * input without persisting anything to disk.
 */
const makeApiTokenTarget = Effect.fnUntraced(function* (
  rawApiToken: string,
  envAccountId: string | undefined,
  requestedAccount: string | undefined,
): Effect.fn.Return<ResolvedCloudflareTarget, CliOperatorError> {
  const trimmedToken = rawApiToken.trim();
  if (trimmedToken.length === 0) {
    return yield* new CliOperatorError({
      reason: 'auth_failed',
      message: 'Cloudflare API token cannot be empty.',
    });
  }

  const redactedToken = Redacted.make(trimmedToken);
  const resolvedAccountRaw = requestedAccount ?? envAccountId;
  if (resolvedAccountRaw === undefined || resolvedAccountRaw.length === 0) {
    return yield* new CliOperatorError({
      reason: 'invalid_target',
      message: 'CLOUDFLARE_API_TOKEN is set, but no target Cloudflare account ID was provided.',
      guidance: 'Pass --account <account-id> or export CLOUDFLARE_ACCOUNT_ID.',
    });
  }

  const resolvedAccount = yield* assertValidAccountId(resolvedAccountRaw);
  if (
    requestedAccount !== undefined &&
    envAccountId !== undefined &&
    envAccountId.toLowerCase() !== requestedAccount
  ) {
    return yield* new CliOperatorError({
      reason: 'account_mismatch',
      message:
        `Requested account "${requestedAccount}" does not match CLOUDFLARE_ACCOUNT_ID ` +
        `"${envAccountId.toLowerCase()}".`,
      guidance: 'Pass one unambiguous Cloudflare account ID and retry.',
    });
  }

  return {
    accountId: resolvedAccount,
    authMethod: 'api_token',
    profileName: undefined,
    getAuthHeaders: Effect.sync(() => ({
      Authorization: `Bearer ${Redacted.value(redactedToken)}`,
    })),
    getCloudflareProviderEnv: Effect.sync((): CloudflareProviderEnv => ({
      CI: 'true',
      CLOUDFLARE_ACCOUNT_ID: resolvedAccount,
      CLOUDFLARE_API_TOKEN: Redacted.value(redactedToken),
    })),
  };
});

/**
 * Prompts interactively for either a zero-persistence session Cloudflare API token + account ID or
 * Alchemy's interactive profile authentication flow.
 */
const promptInteractiveAuth = Effect.fnUntraced(function* (
  console: OperatorConsoleShape,
  selectedProfile: string,
  requestedAccount: string | undefined,
): Effect.fn.Return<ResolvedCloudflareTarget, CliOperatorError> {
  const mode = yield* console.promptSelect<'session_token' | 'profile_oauth'>({
    message: `Cloudflare credentials not found for profile "${selectedProfile}". Choose authentication method`,
    choices: [
      {
        title: 'Enter Cloudflare API token + account ID for this session only (not saved)',
        value: 'session_token',
      },
      {
        title: `Authenticate and save Alchemy profile "${selectedProfile}" (browser OAuth / stored profile)`,
        value: 'profile_oauth',
      },
    ],
  });
  if (mode === 'session_token') {
    const token = yield* console.promptSecret({
      message: 'Cloudflare API token (used in memory for this run only)',
    });
    const accountInput =
      requestedAccount ??
      (yield* console.promptText({
        message: 'Cloudflare Account ID (32-character hex)',
      })).trim();
    const accountId = yield* assertValidAccountId(accountInput);
    if (requestedAccount !== undefined && requestedAccount !== accountId) {
      return yield* new CliOperatorError({
        reason: 'account_mismatch',
        message: `Entered Cloudflare account "${accountId}" does not match requested account "${requestedAccount}".`,
      });
    }

    return yield* makeApiTokenTarget(Redacted.value(token), accountId, requestedAccount);
  }

  yield* configureInteractiveProfile(selectedProfile);
  const loaded = yield* readPinnedProfileEnvironment(selectedProfile);
  const accountId = yield* assertValidAccountId(loaded.accountId);
  if (requestedAccount !== undefined && requestedAccount !== accountId) {
    return yield* new CliOperatorError({
      reason: 'account_mismatch',
      message:
        `Requested Cloudflare account "${requestedAccount}" does not match authenticated ` +
        `profile "${selectedProfile}" account "${accountId}".`,
      guidance:
        'Switch to the profile for the requested account with --profile <name>, or omit --account.',
    });
  }

  return {
    accountId,
    authMethod: 'profile',
    profileName: selectedProfile,
    getAuthHeaders: Effect.sync(() => formatCredentialsHeaders(loaded.creds)),
    getCloudflareProviderEnv: Effect.sync(() =>
      buildCloudflareProviderEnv(accountId, loaded.creds, selectedProfile),
    ),
  };
});

/**
 * Resolves Cloudflare credentials through a pinned Alchemy profile, falling back to guided
 * interactive authentication when permitted.
 */
const resolveProfileTarget = Effect.fnUntraced(function* (
  console: OperatorConsoleShape,
  options: ResolveAuthTargetOptions,
  requestedAccount: string | undefined,
): Effect.fn.Return<ResolvedCloudflareTarget, CliOperatorError> {
  const selectedProfile = options.profile ?? (yield* readCurrentProfileName());
  const loadedResult = yield* readPinnedProfileEnvironment(selectedProfile).pipe(Effect.result);
  if (loadedResult._tag === 'Failure') {
    if (!options.interactive) {
      return yield* loadedResult.failure;
    }

    return yield* promptInteractiveAuth(console, selectedProfile, requestedAccount);
  }

  const loaded = loadedResult.success;
  const accountId = yield* assertValidAccountId(loaded.accountId);
  if (requestedAccount !== undefined && requestedAccount !== accountId) {
    return yield* new CliOperatorError({
      reason: 'account_mismatch',
      message:
        `Requested Cloudflare account "${requestedAccount}" does not match authenticated ` +
        `profile "${selectedProfile}" account "${accountId}".`,
      guidance:
        'Switch to the profile for the requested account with --profile <name>, or omit --account.',
    });
  }

  return {
    accountId,
    authMethod: 'profile',
    profileName: selectedProfile,
    getAuthHeaders: Effect.sync(() => formatCredentialsHeaders(loaded.creds)),
    getCloudflareProviderEnv: Effect.sync(() =>
      buildCloudflareProviderEnv(accountId, loaded.creds, selectedProfile),
    ),
  };
});

/**
 * Resolves Cloudflare credentials and target account identity through Alchemy's supported profile
 * flow, interactive session token entry, or CI environment credentials.
 */
export class CloudflareAuth extends Context.Service<CloudflareAuth, CloudflareAuthShape>()(
  '@tarlane/cli/CloudflareAuth',
) {
  /**
   * Live implementation backed by pinned Alchemy profiles, interactive prompts, and CI env vars.
   */
  static readonly layerLive = Layer.effect(
    CloudflareAuth,
    Effect.gen(function* () {
      const console = yield* OperatorConsole;
      return {
        resolveTarget: Effect.fn('CloudflareAuth.resolveTarget')(function* (
          options: ResolveAuthTargetOptions,
        ): Effect.fn.Return<ResolvedCloudflareTarget, CliOperatorError> {
          const requestedAccount =
            options.requestedAccountId !== undefined
              ? yield* assertValidAccountId(options.requestedAccountId)
              : undefined;

          const envApiToken = Option.getOrUndefined(
            yield* Config.String('CLOUDFLARE_API_TOKEN').pipe(
              Config.option,
              Effect.orElseSucceed(() => Option.none<string>()),
            ),
          )?.trim();
          const envAccountId = Option.getOrUndefined(
            yield* Config.String('CLOUDFLARE_ACCOUNT_ID').pipe(
              Config.option,
              Effect.orElseSucceed(() => Option.none<string>()),
            ),
          )?.trim();
          if (envApiToken && options.profile === undefined) {
            return yield* makeApiTokenTarget(envApiToken, envAccountId, requestedAccount);
          }

          return yield* resolveProfileTarget(console, options, requestedAccount);
        }),
      };
    }),
  );

  /**
   * Deterministic test double returning a scripted account or simulated auth/mismatch failure.
   */
  static layerTest(
    fixture:
      | {
          readonly accountId: string;
          readonly authMethod?: 'profile' | 'api_token' | undefined;
          readonly profileName?: string | undefined;
        }
      | { readonly fail: CliOperatorError },
  ) {
    if ('fail' in fixture) {
      return Layer.succeed(CloudflareAuth, {
        resolveTarget: () => Effect.fail(fixture.fail),
      });
    }

    return Layer.succeed(CloudflareAuth, {
      resolveTarget: (options) =>
        Effect.gen(function* () {
          const normalized = fixture.accountId.toLowerCase();
          if (
            options.requestedAccountId !== undefined &&
            options.requestedAccountId.toLowerCase() !== normalized
          ) {
            return yield* new CliOperatorError({
              reason: 'account_mismatch',
              message:
                `Requested Cloudflare account "${options.requestedAccountId}" does not match ` +
                `authenticated account "${fixture.accountId}".`,
            });
          }

          const profileName = options.profile ?? fixture.profileName ?? 'default';
          return {
            accountId: normalized,
            authMethod: fixture.authMethod ?? 'profile',
            profileName,
            getAuthHeaders: Effect.succeed({ Authorization: 'Bearer test-token' }),
            getCloudflareProviderEnv: Effect.succeed({
              CI: 'true',
              ALCHEMY_PROFILE: profileName,
              CLOUDFLARE_ACCOUNT_ID: normalized,
              CLOUDFLARE_API_TOKEN: 'test-token',
            }),
          };
        }),
    });
  }
}
