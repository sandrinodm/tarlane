import { Effect, Option } from 'effect';
import { Command, Flag } from 'effect/cli';

import type { LoginProviderId } from './stack/stack.ts';

import {
  accountFlag,
  buildConfigureEdits,
  configurableStageFlag,
  dryRunFlag,
  jsonFlag,
  nonInteractiveFlag,
  profileFlag,
  stageFlag,
  yesFlag,
} from './cli-flags.ts';
import { reportCliFailure } from './cli-report.ts';
import { runBackup } from './commands/backup.ts';
import { runConfigure } from './commands/configure.ts';
import { runDeploy } from './commands/deploy.ts';
import { runDoctor } from './commands/doctor.ts';
import { runRollback } from './commands/rollback.ts';
import { runStatus } from './commands/status.ts';
import { runUpgrade } from './commands/upgrade.ts';
import { destroyCommand } from './destroy-command.ts';
import { assertNoSecretsInArgv } from './policy/settings.ts';
import { OPTIONAL_FEATURE_SECRET_NAMES } from './schemas.ts';
import { ReleaseLoader } from './services/release.ts';

/**
 * `tarlane deploy` subcommand.
 */
export const deployCommand = Command.make(
  'deploy',
  {
    stage: configurableStageFlag,
    account: accountFlag,
    profile: profileFlag,
    config: Flag.String('config').pipe(
      Flag.optional,
      Flag.withDescription('Path to a validated non-secret JSON configuration file.'),
    ),
    nonInteractive: nonInteractiveFlag,
    yes: yesFlag,
    dryRun: dryRunFlag,
    resume: Flag.Boolean('resume').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Resume pending workers.dev login setup or an interrupted deploy.'),
    ),
    acknowledgeMaintenance: Flag.Boolean('acknowledge-maintenance').pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        'Acknowledge maintenance window / write quiescence for breaking schema migrations.',
      ),
    ),
  },
  (args) =>
    runDeploy({
      stage: Option.getOrUndefined(args.stage),
      account: Option.getOrUndefined(args.account),
      profile: Option.getOrUndefined(args.profile),
      configFile: Option.getOrUndefined(args.config),
      nonInteractive: args.nonInteractive,
      yes: args.yes,
      dryRun: args.dryRun,
      resume: args.resume,
      acknowledgeMaintenance: args.acknowledgeMaintenance,
    }).pipe(Effect.asVoid),
).pipe(
  Command.withDescription(
    'Install a new Tarlane stage or resume an existing installation (default stage: prod).',
  ),
);

/**
 * `tarlane status` subcommand.
 */
export const statusCommand = Command.make(
  'status',
  {
    stage: stageFlag,
    account: accountFlag,
    profile: profileFlag,
    json: jsonFlag,
  },
  (args) =>
    runStatus({
      stage: args.stage,
      account: Option.getOrUndefined(args.account),
      profile: Option.getOrUndefined(args.profile),
      json: args.json,
    }).pipe(Effect.asVoid),
).pipe(
  Command.withDescription(
    'Read-only inspection of installed release, stage, resource IDs, URLs, and configuration summary.',
  ),
);

/**
 * `tarlane doctor` subcommand.
 */
export const doctorCommand = Command.make(
  'doctor',
  {
    stage: stageFlag,
    account: accountFlag,
    profile: profileFlag,
    json: jsonFlag,
  },
  (args) =>
    runDoctor({
      stage: args.stage,
      account: Option.getOrUndefined(args.account),
      profile: Option.getOrUndefined(args.profile),
      json: args.json,
    }).pipe(Effect.asVoid),
).pipe(
  Command.withDescription(
    'Read-only verification of bindings, configuration, and unauthenticated service endpoint contracts.',
  ),
);

/**
 * `tarlane configure` subcommand.
 */
export const configureCommand = Command.make(
  'configure',
  {
    stage: configurableStageFlag,
    account: accountFlag,
    profile: profileFlag,
    config: Flag.String('config').pipe(
      Flag.optional,
      Flag.withDescription('Path to a validated non-secret JSON configuration patch file.'),
    ),
    webDomain: Flag.String('web-domain').pipe(
      Flag.optional,
      Flag.withDescription('Custom dashboard hostname, or "none" to clear to workers.dev.'),
    ),
    npmDomain: Flag.String('npm-domain').pipe(
      Flag.optional,
      Flag.withDescription('Custom npm registry hostname, or "none" to clear to workers.dev.'),
    ),
    dockerDomain: Flag.String('docker-domain').pipe(
      Flag.optional,
      Flag.withDescription('Custom Docker registry hostname, or "none" to clear to workers.dev.'),
    ),
    domainStage: Flag.String('domain-stage').pipe(
      Flag.optional,
      Flag.withDescription('Stage authorized to own configured custom domains.'),
    ),
    registryRequireAuth: Flag.String('registry-require-auth').pipe(
      Flag.optional,
      Flag.withDescription('Set npm registry auth gate ("true" or "false").'),
    ),
    dockerRequireAuth: Flag.String('docker-require-auth').pipe(
      Flag.optional,
      Flag.withDescription('Set Docker registry auth gate ("true" or "false").'),
    ),
    dockerEnableDelete: Flag.String('docker-enable-delete').pipe(
      Flag.optional,
      Flag.withDescription('Enable or disable Docker deletes ("true" or "false").'),
    ),
    logLevel: Flag.String('log-level').pipe(
      Flag.optional,
      Flag.withDescription('Worker log level (trace, debug, info, warn, error, fatal, none).'),
    ),
    privateNotFoundMode: Flag.Literals('private-not-found-mode', ['hide', 'reveal']).pipe(
      Flag.optional,
      Flag.withDescription(
        'Visibility mode for unauthorized private npm lookups (hide or reveal).',
      ),
    ),
    sessionIdleSeconds: Flag.Int('session-idle-seconds').pipe(
      Flag.optional,
      Flag.withDescription('Idle dashboard session lifetime in seconds.'),
    ),
    sessionAbsoluteSeconds: Flag.Int('session-absolute-seconds').pipe(
      Flag.optional,
      Flag.withDescription('Absolute dashboard session lifetime in seconds.'),
    ),
    disableProvider: Flag.Literals('disable-provider', ['auth0', 'github', 'google', 'okta']).pipe(
      Flag.optional,
      Flag.withDescription('Explicitly disable an enabled dashboard login provider.'),
    ),
    disableOptionalFeature: Flag.Literals(
      'disable-optional-feature',
      OPTIONAL_FEATURE_SECRET_NAMES,
    ).pipe(
      Flag.atLeast(0),
      Flag.withDescription(
        'Turn off an optional feature and remove its secret, given by variable name. Repeat for more than one.',
      ),
    ),
    dryRun: dryRunFlag,
    nonInteractive: nonInteractiveFlag,
    yes: yesFlag,
  },
  (args) =>
    Effect.gen(function* () {
      const edits = yield* buildConfigureEdits(args);
      const disableProviders: ReadonlyArray<LoginProviderId> = Option.isSome(args.disableProvider)
        ? [args.disableProvider.value]
        : [];
      yield* runConfigure({
        stage: Option.getOrUndefined(args.stage),
        account: Option.getOrUndefined(args.account),
        profile: Option.getOrUndefined(args.profile),
        configFile: Option.getOrUndefined(args.config),
        edits,
        disableProviders,
        disableOptionalSecrets: args.disableOptionalFeature,
        dryRun: args.dryRun,
        nonInteractive: args.nonInteractive,
        yes: args.yes,
      });
    }),
).pipe(
  Command.withDescription(
    'Update non-secret configuration on an existing Tarlane stage while preserving unedited settings.',
  ),
);

/**
 * `tarlane upgrade` subcommand.
 */
export const upgradeCommand = Command.make(
  'upgrade',
  {
    stage: stageFlag,
    account: accountFlag,
    profile: profileFlag,
    dryRun: dryRunFlag,
    acknowledgeMaintenance: Flag.Boolean('acknowledge-maintenance').pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        'Acknowledge maintenance window / write quiescence for breaking schema migrations.',
      ),
    ),
    checkpointOut: Flag.String('checkpoint-out').pipe(
      Flag.optional,
      Flag.withDescription('Optional output path for the pre-upgrade checkpoint file.'),
    ),
    nonInteractive: nonInteractiveFlag,
    yes: yesFlag,
  },
  (args) =>
    runUpgrade({
      stage: args.stage,
      account: Option.getOrUndefined(args.account),
      profile: Option.getOrUndefined(args.profile),
      dryRun: args.dryRun,
      acknowledgeMaintenance: args.acknowledgeMaintenance,
      checkpointOut: Option.getOrUndefined(args.checkpointOut),
      nonInteractive: args.nonInteractive,
      yes: args.yes,
    }).pipe(Effect.asVoid),
).pipe(
  Command.withDescription(
    'Inspect (--dry-run) and safely upgrade an existing Tarlane stage with pre-change checkpoints.',
  ),
);

/**
 * `tarlane backup` subcommand.
 */
export const backupCommand = Command.make(
  'backup',
  {
    stage: stageFlag,
    account: accountFlag,
    profile: profileFlag,
    out: Flag.String('out').pipe(
      Flag.optional,
      Flag.withDescription('Output path for the private recovery record (never overwrites).'),
    ),
    exportD1: Flag.Boolean('export-d1').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Also export a durable D1 SQL dump alongside the Time Travel bookmark.'),
    ),
    inventoryR2: Flag.Boolean('inventory-r2').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Also capture a read-only R2 bucket object inventory.'),
    ),
  },
  (args) =>
    runBackup({
      stage: args.stage,
      account: Option.getOrUndefined(args.account),
      profile: Option.getOrUndefined(args.profile),
      out: Option.getOrUndefined(args.out),
      exportD1: args.exportD1,
      inventoryR2: args.inventoryR2,
    }).pipe(Effect.asVoid),
).pipe(
  Command.withDescription(
    'Capture a private recovery record (D1 Time Travel bookmark, active Worker versions, migrations, optional D1 export and R2 inventory).',
  ),
);

/**
 * `tarlane rollback` subcommand.
 */
export const rollbackCommand = Command.make(
  'rollback',
  {
    stage: stageFlag,
    account: accountFlag,
    profile: profileFlag,
    record: Flag.String('record').pipe(
      Flag.withDescription('Path to the backup or checkpoint JSON record for the target release.'),
    ),
    dryRun: dryRunFlag,
    nonInteractive: nonInteractiveFlag,
    yes: yesFlag,
  },
  (args) =>
    runRollback({
      stage: args.stage,
      account: Option.getOrUndefined(args.account),
      profile: Option.getOrUndefined(args.profile),
      recordPath: args.record,
      dryRun: args.dryRun,
      nonInteractive: args.nonInteractive,
      yes: args.yes,
    }).pipe(Effect.asVoid),
).pipe(
  Command.withDescription(
    'Safely roll back to a prior compatible release using that exact packaged @tarlane/cli version.',
  ),
);

/**
 * Root `tarlane` CLI command tree.
 */
export const tarlaneCommand = Command.make('tarlane').pipe(
  Command.withDescription(
    'Operator CLI for installing, inspecting, configuring, upgrading, backing up, rolling back, and deleting Tarlane on Cloudflare.',
  ),
  Command.withSubcommands([
    deployCommand,
    statusCommand,
    doctorCommand,
    configureCommand,
    upgradeCommand,
    backupCommand,
    rollbackCommand,
    destroyCommand,
  ]),
);

/**
 * Runs the Tarlane CLI with an explicit argument list (`argv`, without node/script prefix).
 */
export const runTarlaneCli = Effect.fn('Cli.runTarlaneCli')(function* (
  argv: ReadonlyArray<string>,
) {
  yield* Effect.gen(function* () {
    yield* assertNoSecretsInArgv(argv);
    const releaseLoader = yield* ReleaseLoader;
    const version = yield* releaseLoader.readPackageVersion;
    const runner = Command.runWith(tarlaneCommand, { version, renderErrors: false });
    yield* runner(argv);
  }).pipe(Effect.tapCause(reportCliFailure));
});
