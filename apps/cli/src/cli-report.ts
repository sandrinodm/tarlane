import { Cause, Effect, Option } from 'effect';
import { CliError } from 'effect/cli';

import { inspectErrorCause, safeErrorMessage } from './errors.ts';
import { OperatorConsole } from './services/console.ts';

/**
 * Lists what is wrong with the command line when a run failed on its arguments. The list is empty
 * when only the help text was requested, and `undefined` when the run failed for another reason.
 */
function usageProblems(cause: Cause.Cause<unknown>): ReadonlyArray<string> | undefined {
  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
  return CliError.isCliError(error) && error._tag === 'ShowHelp'
    ? error.errors.map((problem) => safeErrorMessage(problem, 'Invalid arguments'))
    : undefined;
}

/**
 * Prints why a run failed on stderr. The help text of a usage error is already on stdout.
 */
export const reportCliFailure = Effect.fnUntraced(function* (cause: Cause.Cause<unknown>) {
  const console = yield* OperatorConsole;
  const inspected = inspectErrorCause(cause, 'Command failed');
  if (inspected.operator !== undefined) {
    yield* console.writeErr(`Error [${inspected.operator.reason}]: ${inspected.operator.message}`);
    if (inspected.operator.guidance !== undefined) {
      yield* console.writeErr(`Guidance: ${inspected.operator.guidance}`);
    }

    return;
  }

  for (const message of usageProblems(cause) ?? [inspected.message]) {
    yield* console.writeErr(`Error: ${message}`);
  }
});
