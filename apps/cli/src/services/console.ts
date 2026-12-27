import { Context, Effect, FileSystem, Layer, Path, Redacted, Ref, Terminal } from 'effect';
import { Prompt } from 'effect/cli';

import { CliOperatorError, redactSecrets } from '../errors.ts';

/**
 * One option presented in an interactive select prompt.
 */
interface ConsoleSelectOption<T extends string> {
  /**
   * Display label shown to the operator.
   */
  readonly title: string;

  /**
   * Underlying value returned when selected.
   */
  readonly value: T;

  /**
   * Optional helper description.
   */
  readonly description?: string | undefined;
}

/**
 * Shape of the `OperatorConsole` service.
 */
export interface OperatorConsoleShape {
  /**
   * Whether interactive prompts are permitted on this session.
   */
  readonly isInteractive: Effect.Effect<boolean>;

  /**
   * Registers a redacted secret so every subsequent stdout/stderr write scrubs its value.
   */
  readonly registerSecret: (secret: Redacted.Redacted) => Effect.Effect<void>;

  /**
   * Writes a line to stdout after redacting any registered secrets.
   */
  readonly writeOut: (line: string) => Effect.Effect<void>;

  /**
   * Writes a line to stderr after redacting any registered secrets.
   */
  readonly writeErr: (line: string) => Effect.Effect<void>;

  /**
   * Prompts for a plain text answer interactively.
   */
  readonly promptText: (options: {
    readonly message: string;
    readonly defaultValue?: string | undefined;
  }) => Effect.Effect<string, CliOperatorError>;

  /**
   * Prompts for a masked secret interactively and registers it for output redaction.
   */
  readonly promptSecret: (options: {
    readonly message: string;
  }) => Effect.Effect<Redacted.Redacted, CliOperatorError>;

  /**
   * Prompts for a yes/no confirmation interactively.
   */
  readonly promptConfirm: (options: {
    readonly message: string;
    readonly initial?: boolean | undefined;
  }) => Effect.Effect<boolean, CliOperatorError>;

  /**
   * Prompts the operator to choose one option from a list interactively.
   */
  readonly promptSelect: <T extends string>(options: {
    readonly message: string;
    readonly choices: ReadonlyArray<ConsoleSelectOption<T>>;
  }) => Effect.Effect<T, CliOperatorError>;
}

/**
 * Scripted test console configuration and recorded output buffers.
 */
export interface TestConsoleController {
  /**
   * All lines written to stdout.
   */
  readonly stdout: Array<string>;

  /**
   * All lines written to stderr.
   */
  readonly stderr: Array<string>;

  /**
   * Ready-to-provide `Layer` for `OperatorConsole`.
   */
  readonly layer: Layer.Layer<OperatorConsole>;
}

/**
 * Options for building a deterministic test `OperatorConsole`.
 */
export interface TestConsoleOptions {
  /**
   * Whether the simulated terminal is interactive (defaults to `false`).
   */
  readonly interactive?: boolean | undefined;

  /**
   * FIFO queue of plain text responses.
   */
  readonly textAnswers?: ReadonlyArray<string> | undefined;

  /**
   * FIFO queue of masked secret responses.
   */
  readonly secretAnswers?: ReadonlyArray<string> | undefined;

  /**
   * FIFO queue of boolean confirmation responses.
   */
  readonly confirmAnswers?: ReadonlyArray<boolean> | undefined;

  /**
   * FIFO queue of select responses.
   */
  readonly selectAnswers?: ReadonlyArray<string> | undefined;

  /**
   * When `true`, prompts simulate user cancellation (`Ctrl+C`).
   */
  readonly cancelOnPrompt?: boolean | undefined;
}

/**
 * Maps a terminal quit error into a typed operator cancellation error.
 */
function mapPromptQuit(error: Terminal.QuitError): CliOperatorError {
  return new CliOperatorError({
    reason: 'cancelled',
    message: `Operation cancelled by operator (${error._tag}).`,
  });
}

/**
 * Captured platform services required to execute interactive `effect/cli` prompts.
 */
interface PromptRuntimeServices {
  /**
   * Terminal service reading keystrokes and rendering prompts.
   */
  readonly terminal: Terminal.Terminal;

  /**
   * File system service required by `Prompt.Environment`.
   */
  readonly fs: FileSystem.FileSystem;

  /**
   * Path service required by `Prompt.Environment`.
   */
  readonly path: Path.Path;
}

/**
 * Runs an `effect/cli` `Prompt` using captured `Terminal`, `FileSystem`, and `Path` services.
 */
function runInteractivePrompt<A>(
  prompt: Prompt.Prompt<A>,
  services: PromptRuntimeServices,
): Effect.Effect<A, CliOperatorError> {
  return Prompt.run(prompt).pipe(
    Effect.provideService(Terminal.Terminal, services.terminal),
    Effect.provideService(FileSystem.FileSystem, services.fs),
    Effect.provideService(Path.Path, services.path),
    Effect.mapError(mapPromptQuit),
  );
}

/**
 * Mutable options passed to `Prompt.String`.
 */
interface TextPromptInput {
  /**
   * Prompt label.
   */
  readonly message: string;

  /**
   * Optional pre-filled default text.
   */
  default?: string;
}

/**
 * Mutable options passed to `Prompt.Confirm`.
 */
interface ConfirmPromptInput {
  /**
   * Confirmation question.
   */
  readonly message: string;

  /**
   * Optional initial yes/no value.
   */
  initial?: boolean;
}

/**
 * Mutable select choice entry passed to `Prompt.Select`.
 */
interface SelectChoiceInput<T extends string> {
  /**
   * Human-readable choice title.
   */
  readonly title: string;

  /**
   * Selected value.
   */
  readonly value: T;

  /**
   * Optional secondary description.
   */
  description?: string;
}

/**
 * Builds the interactive prompt handlers for the live terminal console.
 */
function buildLivePromptHandlers(params: {
  readonly interactive: boolean;
  readonly promptServices: PromptRuntimeServices;
  readonly registerSecret: (secret: Redacted.Redacted) => Effect.Effect<void>;
}): Pick<OperatorConsoleShape, 'promptText' | 'promptSecret' | 'promptConfirm' | 'promptSelect'> {
  const { interactive, promptServices, registerSecret } = params;
  return {
    promptText: (options) => {
      if (!interactive) {
        return Effect.fail(
          new CliOperatorError({
            reason: 'validation_failed',
            message: `Cannot prompt for "${options.message}" in a non-interactive terminal.`,
            guidance: 'Provide complete inputs via --config or environment variables.',
          }),
        );
      }

      const promptOptions: TextPromptInput = { message: options.message };
      if (options.defaultValue !== undefined) {
        promptOptions.default = options.defaultValue;
      }

      return runInteractivePrompt(Prompt.String(promptOptions), promptServices);
    },
    promptSecret: (options) =>
      interactive
        ? runInteractivePrompt(Prompt.Password({ message: options.message }), promptServices).pipe(
            Effect.tap((secret) => registerSecret(secret)),
          )
        : Effect.fail(
            new CliOperatorError({
              reason: 'secret_missing',
              message: `Cannot prompt for secret "${options.message}" in a non-interactive terminal.`,
              guidance: 'Export the required secret environment variable before running.',
            }),
          ),
    promptConfirm: (options) => {
      if (!interactive) {
        return Effect.fail(
          new CliOperatorError({
            reason: 'validation_failed',
            message: `Confirmation required ("${options.message}") in a non-interactive terminal.`,
            guidance: 'Pass --yes to confirm safe non-interactive changes.',
          }),
        );
      }

      const confirmOptions: ConfirmPromptInput = { message: options.message };
      if (options.initial !== undefined) {
        confirmOptions.initial = options.initial;
      }

      return runInteractivePrompt(Prompt.Confirm(confirmOptions), promptServices);
    },
    promptSelect: (options) => {
      if (!interactive) {
        return Effect.fail(
          new CliOperatorError({
            reason: 'validation_failed',
            message: `Selection required ("${options.message}") in a non-interactive terminal.`,
            guidance: 'Provide explicit flags or a validated --config file.',
          }),
        );
      }

      const choices = options.choices.map((choice) => {
        const entry: SelectChoiceInput<(typeof options.choices)[number]['value']> = {
          title: choice.title,
          value: choice.value,
        };
        if (choice.description !== undefined) {
          entry.description = choice.description;
        }

        return entry;
      });
      return runInteractivePrompt(
        Prompt.Select({ message: options.message, choices }),
        promptServices,
      );
    },
  };
}

/**
 * Builds deterministic scripted prompt handlers for `OperatorConsole.makeTest`.
 */
function buildTestPromptHandlers(params: {
  readonly options: TestConsoleOptions;
  readonly interactive: boolean;
  readonly secrets: Array<Redacted.Redacted>;
}): Pick<OperatorConsoleShape, 'promptText' | 'promptSecret' | 'promptConfirm' | 'promptSelect'> {
  const { options, interactive, secrets } = params;
  const textQueue = [...(options.textAnswers ?? [])];
  const secretQueue = [...(options.secretAnswers ?? [])];
  const confirmQueue = [...(options.confirmAnswers ?? [])];
  const selectQueue = [...(options.selectAnswers ?? [])];

  /**
   * Fails immediately when prompts are cancelled or the terminal is non-interactive.
   */
  const checkPromptAllowed = (message: string, reason: 'validation_failed' | 'secret_missing') => {
    if (options.cancelOnPrompt) {
      return Effect.fail(
        new CliOperatorError({ reason: 'cancelled', message: 'Prompt cancelled.' }),
      );
    }

    if (!interactive) {
      return Effect.fail(
        new CliOperatorError({
          reason,
          message: `Non-interactive terminal cannot prompt for "${message}".`,
        }),
      );
    }

    return undefined;
  };

  return {
    promptText: (prompt) =>
      checkPromptAllowed(prompt.message, 'validation_failed') ??
      Effect.succeed(textQueue.shift() ?? prompt.defaultValue ?? ''),
    promptSecret: (prompt) => {
      const blocked = checkPromptAllowed(prompt.message, 'secret_missing');
      if (blocked !== undefined) {
        return blocked;
      }

      const next = secretQueue.shift();
      if (next === undefined) {
        return Effect.fail(
          new CliOperatorError({
            reason: 'secret_missing',
            message: `No secret provided for "${prompt.message}".`,
          }),
        );
      }

      const redacted = Redacted.make(next);
      secrets.push(redacted);
      return Effect.succeed(redacted);
    },
    promptConfirm: (prompt) =>
      checkPromptAllowed(prompt.message, 'validation_failed') ??
      Effect.succeed(confirmQueue.shift() ?? prompt.initial ?? false),
    promptSelect: (prompt) => {
      const blocked = checkPromptAllowed(prompt.message, 'validation_failed');
      if (blocked !== undefined) {
        return blocked;
      }

      const next = selectQueue.shift();
      const found = prompt.choices.find((choice) => choice.value === next) ?? prompt.choices[0];
      return found !== undefined
        ? Effect.succeed(found.value)
        : Effect.fail(
            new CliOperatorError({
              reason: 'validation_failed',
              message: `No options available for "${prompt.message}".`,
            }),
          );
    },
  };
}

/**
 * Console I/O and interactive prompt boundary with automatic secret scrubbing.
 */
export class OperatorConsole extends Context.Service<OperatorConsole, OperatorConsoleShape>()(
  '@tarlane/cli/OperatorConsole',
) {
  /**
   * Live implementation backed by `effect/cli` `Prompt` and `process.stdout`/`process.stderr`.
   */
  static readonly layerLive = Layer.effect(
    OperatorConsole,
    Effect.gen(function* () {
      const terminal = yield* Terminal.Terminal;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const promptServices = { terminal, fs, path };
      const secretsRef = yield* Ref.make<ReadonlyArray<Redacted.Redacted>>([]);
      const interactive = process.stdin.isTTY && process.stdout.isTTY;

      const scrub = Effect.fnUntraced(function* (text: string) {
        const secrets = yield* Ref.get(secretsRef);
        return redactSecrets(text, secrets);
      });

      const registerSecret = Effect.fnUntraced(function* (secret: Redacted.Redacted) {
        yield* Ref.update(secretsRef, (current) => [...current, secret]);
      });

      const writeOut = Effect.fnUntraced(function* (line: string) {
        const safe = yield* scrub(line);
        yield* Effect.sync(() => {
          process.stdout.write(`${safe}\n`);
        });
      });

      const writeErr = Effect.fnUntraced(function* (line: string) {
        const safe = yield* scrub(line);
        yield* Effect.sync(() => {
          process.stderr.write(`${safe}\n`);
        });
      });
      return {
        isInteractive: Effect.succeed(interactive),
        registerSecret,
        writeOut,
        writeErr,
        ...buildLivePromptHandlers({ interactive, promptServices, registerSecret }),
      };
    }),
  );

  /**
   * Deterministic test double recording stdout/stderr and answering scripted prompts.
   */
  static makeTest(options: TestConsoleOptions = {}): TestConsoleController {
    const stdout: Array<string> = [];
    const stderr: Array<string> = [];
    const secrets: Array<Redacted.Redacted> = [];
    const interactive = options.interactive ?? false;
    const layer = Layer.succeed(OperatorConsole, {
      isInteractive: Effect.succeed(interactive),
      registerSecret: (secret) =>
        Effect.sync(() => {
          secrets.push(secret);
        }),
      writeOut: (line) =>
        Effect.sync(() => {
          stdout.push(redactSecrets(line, secrets));
        }),
      writeErr: (line) =>
        Effect.sync(() => {
          stderr.push(redactSecrets(line, secrets));
        }),
      ...buildTestPromptHandlers({ options, interactive, secrets }),
    });

    return { stdout, stderr, layer };
  }
}
