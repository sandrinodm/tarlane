import { Effect, Option } from 'effect';
import { Command, Flag } from 'effect/cli';

import { accountFlag, dryRunFlag, nonInteractiveFlag, profileFlag } from './cli-flags.ts';
import { runDestroy } from './commands/destroy.ts';

/**
 * `tarlane destroy` subcommand. `--stage` is required here, so a bare `destroy` can't delete
 * `prod`.
 */
export const destroyCommand = Command.make(
  'destroy',
  {
    stage: Flag.String('stage').pipe(Flag.withDescription('Stage to delete (required).')),
    account: accountFlag,
    profile: profileFlag,
    dryRun: dryRunFlag,
    deleteData: Flag.Boolean('delete-data').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Also delete a D1 database that holds users, packages or credentials.'),
    ),
    confirm: Flag.String('confirm').pipe(
      Flag.optional,
      Flag.withDescription('Repeat the stage name to delete it without a prompt.'),
    ),
    nonInteractive: nonInteractiveFlag,
  },
  (args) =>
    runDestroy({
      stage: args.stage,
      account: Option.getOrUndefined(args.account),
      profile: Option.getOrUndefined(args.profile),
      dryRun: args.dryRun,
      deleteData: args.deleteData,
      confirm: Option.getOrUndefined(args.confirm),
      nonInteractive: args.nonInteractive,
    }).pipe(Effect.asVoid),
).pipe(
  Command.withDescription(
    'Permanently delete a Tarlane stage, including one whose first install failed.',
  ),
);
