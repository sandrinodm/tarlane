import { Effect, Option } from 'effect';
import { Flag } from 'effect/cli';

import type { ConfigFileInput } from './schemas.ts';

import { CliOperatorError } from './errors.ts';

/**
 * Shared stage flag defaulting to `prod`.
 */
export const stageFlag = Flag.String('stage').pipe(
  Flag.withDefault('prod'),
  Flag.withDescription('Tarlane deployment stage name (default: prod).'),
);

/**
 * Optional stage flag for commands with `--config`, whose file can name the stage too.
 */
export const configurableStageFlag = Flag.String('stage').pipe(
  Flag.optional,
  Flag.withDescription(
    'Tarlane deployment stage name (default: "stage" in the --config file, then prod).',
  ),
);

/**
 * Shared optional Cloudflare account ID flag.
 */
export const accountFlag = Flag.String('account').pipe(
  Flag.optional,
  Flag.withDescription('Explicit Cloudflare account ID (32-character hex).'),
);

/**
 * Shared optional Alchemy profile name flag.
 */
export const profileFlag = Flag.String('profile').pipe(
  Flag.optional,
  Flag.withDescription('Alchemy Cloudflare profile name.'),
);

/**
 * Shared dry-run preview flag.
 */
export const dryRunFlag = Flag.Boolean('dry-run').pipe(
  Flag.withDefault(false),
  Flag.withDescription('Preview planned actions without applying any changes.'),
);

/**
 * Shared non-interactive flag.
 */
export const nonInteractiveFlag = Flag.Boolean('non-interactive').pipe(
  Flag.withDefault(false),
  Flag.withDescription('Disable interactive prompts and fail on incomplete input.'),
);

/**
 * Shared confirmation flag (never bypasses safety checks).
 */
export const yesFlag = Flag.Boolean('yes').pipe(
  Flag.withDefault(false),
  Flag.withDescription('Confirm safe prompts automatically (never overrides safety checks).'),
);

/**
 * Shared JSON output flag for read-only inspection commands.
 */
export const jsonFlag = Flag.Boolean('json').pipe(
  Flag.withDefault(false),
  Flag.withDescription('Emit machine-readable non-secret JSON output.'),
);

/**
 * Parses an explicit boolean string flag (`true` or `false`) when provided.
 */
function parseOptionalBooleanFlag(
  value: Option.Option<string>,
  flagName: string,
): Effect.Effect<boolean | undefined, CliOperatorError> {
  if (Option.isNone(value)) {
    return Effect.undefined;
  }

  const normalized = value.value.trim().toLowerCase();
  if (normalized === 'true') {
    return Effect.succeed(true);
  }

  if (normalized === 'false') {
    return Effect.succeed(false);
  }

  return Effect.fail(
    new CliOperatorError({
      reason: 'validation_failed',
      message: `Flag --${flagName} must be "true" or "false" (received "${value.value}").`,
    }),
  );
}

/**
 * Parses an optional string flag where `"none"` or `""` explicitly clears an optional setting.
 */
function parseOptionalClearableString(value: Option.Option<string>): string | null | undefined {
  if (Option.isNone(value)) {
    return undefined;
  }

  const trimmed = value.value.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === 'none') {
    return null;
  }

  return trimmed;
}

/**
 * Converts parsed `configure` CLI flags into a `ConfigFileInput` patch without conditional spreads.
 */
export const buildConfigureEdits = Effect.fnUntraced(function* (args: {
  readonly webDomain: Option.Option<string>;
  readonly npmDomain: Option.Option<string>;
  readonly dockerDomain: Option.Option<string>;
  readonly domainStage: Option.Option<string>;
  readonly registryRequireAuth: Option.Option<string>;
  readonly dockerRequireAuth: Option.Option<string>;
  readonly dockerEnableDelete: Option.Option<string>;
  readonly logLevel: Option.Option<string>;
  readonly privateNotFoundMode: Option.Option<'hide' | 'reveal'>;
  readonly sessionIdleSeconds: Option.Option<number>;
  readonly sessionAbsoluteSeconds: Option.Option<number>;
}): Effect.fn.Return<ConfigFileInput, CliOperatorError> {
  const registryRequireAuth = yield* parseOptionalBooleanFlag(
    args.registryRequireAuth,
    'registry-require-auth',
  );
  const dockerRequireAuth = yield* parseOptionalBooleanFlag(
    args.dockerRequireAuth,
    'docker-require-auth',
  );
  const dockerEnableDelete = yield* parseOptionalBooleanFlag(
    args.dockerEnableDelete,
    'docker-enable-delete',
  );

  const edits: { -readonly [K in keyof ConfigFileInput]: ConfigFileInput[K] } = {};
  if (Option.isSome(args.webDomain)) {
    edits.webDomain = parseOptionalClearableString(args.webDomain);
  }

  if (Option.isSome(args.npmDomain)) {
    edits.npmDomain = parseOptionalClearableString(args.npmDomain);
  }

  if (Option.isSome(args.dockerDomain)) {
    edits.dockerDomain = parseOptionalClearableString(args.dockerDomain);
  }

  if (Option.isSome(args.domainStage)) {
    edits.domainStage = parseOptionalClearableString(args.domainStage);
  }

  if (registryRequireAuth !== undefined) {
    edits.registryRequireAuth = registryRequireAuth;
  }

  if (dockerRequireAuth !== undefined) {
    edits.dockerRequireAuth = dockerRequireAuth;
  }

  if (dockerEnableDelete !== undefined) {
    edits.dockerEnableDelete = dockerEnableDelete;
  }

  if (Option.isSome(args.logLevel)) {
    edits.logLevel = args.logLevel.value;
  }

  if (Option.isSome(args.privateNotFoundMode)) {
    edits.privateNotFoundMode = args.privateNotFoundMode.value;
  }

  if (Option.isSome(args.sessionIdleSeconds)) {
    edits.sessionIdleLifetimeSeconds = args.sessionIdleSeconds.value;
  }

  if (Option.isSome(args.sessionAbsoluteSeconds)) {
    edits.sessionAbsoluteLifetimeSeconds = args.sessionAbsoluteSeconds.value;
  }

  return edits;
});
