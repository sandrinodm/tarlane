import type { Scope } from 'effect';

import { PlatformServices } from 'alchemy/Util/PlatformServices';
import { Context, Effect, FileSystem, Layer } from 'effect';

import { CliOperatorError, safeErrorMessage } from '../errors.ts';

/**
 * Creates a private temporary directory for Alchemy's runtime files and removes it with the scope,
 * so no command writes `.alchemy` into the caller's working directory or shares files with another
 * user of the machine.
 */
export const makeAlchemyDir: Effect.Effect<string, CliOperatorError, Scope.Scope> = Effect.gen(
  function* () {
    const platform = yield* Layer.build(PlatformServices);
    const fs = Context.get(platform, FileSystem.FileSystem);
    return yield* fs.makeTempDirectoryScoped({ prefix: 'tarlane-cli-' });
  },
).pipe(
  Effect.mapError(
    (error) =>
      new CliOperatorError({
        reason: 'state_error',
        message: `Could not create a temporary directory: ${safeErrorMessage(error, 'file system error')}.`,
        guidance: 'Make sure the temporary directory of this machine (TMPDIR) is writable.',
      }),
  ),
);
