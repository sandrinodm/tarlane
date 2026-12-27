import { Context, Effect, FileSystem, Layer, Path, Predicate, Schema } from 'effect';

import type { BackupRecord, ConfigFileInput } from '../schemas.ts';

import { CliOperatorError } from '../errors.ts';
import { decodeJsonWithSchema } from '../json.ts';
import { BackupRecordSchema, ConfigFileInputSchema } from '../schemas.ts';

/**
 * Private file mode (`rw-------`) used for backup records, checkpoints, and SQL exports.
 */
const PRIVATE_FILE_MODE = 0o600;

/**
 * Shape of the `LocalFileStore` service.
 */
export interface LocalFileStoreShape {
  /**
   * Reads and strictly validates a non-secret JSON configuration file.
   */
  readonly readConfigFile: (filePath: string) => Effect.Effect<ConfigFileInput, CliOperatorError>;

  /**
   * Reads and strictly validates a recovery record (`backup` or `checkpoint`) JSON file.
   */
  readonly readBackupRecord: (filePath: string) => Effect.Effect<BackupRecord, CliOperatorError>;

  /**
   * Fails when any of `filePaths` already exists, before work is spent on contents that could not
   * be saved.
   */
  readonly assertPathsUnused: (
    filePaths: ReadonlyArray<string>,
  ) => Effect.Effect<void, CliOperatorError>;

  /**
   * Writes a private (`0o600`), overwrite-protected JSON or text file.
   */
  readonly writePrivateFileExclusive: (
    filePath: string,
    contents: string | Uint8Array,
  ) => Effect.Effect<string, CliOperatorError>;
}

/**
 * Recorded write captured by `LocalFileStore.makeTest`.
 */
interface RecordedFileWrite {
  /**
   * Destination path written.
   */
  readonly path: string;

  /**
   * Serialized text content (decoded as UTF-8 for inspection in tests).
   */
  readonly content: string;
}

/**
 * Recording test controller for `LocalFileStore`.
 */
export interface TestLocalFileStoreController {
  /**
   * All files written during the test.
   */
  readonly writes: Array<RecordedFileWrite>;

  /**
   * Test layer implementing `LocalFileStore`.
   */
  readonly layer: Layer.Layer<LocalFileStore>;
}

/**
 * Builds the refusal shown when recovery files would be overwritten.
 */
function existingFilesError(paths: ReadonlyArray<string>): CliOperatorError {
  return new CliOperatorError({
    reason: 'backup_failed',
    message: `Refusing to overwrite existing file(s): ${paths.map((entry) => `"${entry}"`).join(', ')}.`,
    guidance:
      'Choose a new output path so existing recovery files are preserved. Files left by an ' +
      'earlier failed backup can be deleted once you no longer need them.',
  });
}

/**
 * Config fields whose name looks like a secret but whose schema only accepts booleans or a fixed
 * list of names, so they can't carry a credential. Matched exactly, including case.
 */
const NON_SECRET_CONFIG_KEYS: ReadonlySet<string> = new Set<keyof ConfigFileInput>([
  'auth0TokenAuthMethod',
  'disabledOptionalSecrets',
  'enabledOptionalSecrets',
  'oktaTokenAuthMethod',
  'oktaUniversalLogoutRevokeRegistryTokens',
]);

/**
 * Rejects plaintext secret fields inside a parsed config JSON object before schema decoding.
 */
const assertNoSecretKeysInConfig = Effect.fnUntraced(function* (parsed: unknown, filePath: string) {
  if (Predicate.isObject(parsed) && !Array.isArray(parsed)) {
    const forbidden = Object.keys(parsed).filter(
      (key) =>
        /(?:secret|token|password|privateKey|private_key)/iu.test(key) &&
        !NON_SECRET_CONFIG_KEYS.has(key),
    );
    if (forbidden.length > 0) {
      return yield* new CliOperatorError({
        reason: 'validation_failed',
        message: `Configuration file "${filePath}" contains forbidden secret field(s): ${forbidden.join(', ')}.`,
        guidance:
          'Store only non-secret configuration in JSON files. Pass operator secrets via environment variables or masked interactive prompts.',
      });
    }
  }

  return undefined;
});

/**
 * Service handling local configuration inputs and private recovery artifacts without overwriting
 * existing backup files.
 */
export class LocalFileStore extends Context.Service<LocalFileStore, LocalFileStoreShape>()(
  '@tarlane/cli/LocalFileStore',
) {
  /**
   * Live filesystem-backed implementation using Effect `FileSystem` and `Path`.
   */
  static readonly layerLive = Layer.effect(
    LocalFileStore,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const readConfigFile = Effect.fn('LocalFileStore.readConfigFile')(function* (
        filePath: string,
      ) {
        const resolved = path.resolve(filePath);
        const raw = yield* fs.readFileString(resolved).pipe(
          Effect.mapError(
            () =>
              new CliOperatorError({
                reason: 'validation_failed',
                message: `Could not read configuration file "${filePath}".`,
              }),
          ),
        );
        const unknownParsed = yield* decodeJsonWithSchema({
          schema: Schema.Unknown,
          raw,
          reason: 'validation_failed',
          errorMessage: `Configuration file "${filePath}" is not valid JSON.`,
        });
        yield* assertNoSecretKeysInConfig(unknownParsed, filePath);

        return yield* decodeJsonWithSchema({
          schema: ConfigFileInputSchema,
          raw,
          reason: 'validation_failed',
          errorMessage: `Configuration file "${filePath}" failed schema validation.`,
          strict: true,
        });
      });

      const readBackupRecord = Effect.fn('LocalFileStore.readBackupRecord')(function* (
        filePath: string,
      ) {
        const resolved = path.resolve(filePath);
        const raw = yield* fs.readFileString(resolved).pipe(
          Effect.mapError(
            () =>
              new CliOperatorError({
                reason: 'rollback_blocked',
                message: `Could not read recovery record "${filePath}".`,
              }),
          ),
        );
        return yield* decodeJsonWithSchema({
          schema: BackupRecordSchema,
          raw,
          reason: 'rollback_blocked',
          errorMessage: `Recovery record "${filePath}" is invalid or uses an unsupported schema.`,
          strict: true,
        });
      });

      const assertPathsUnused = Effect.fn('LocalFileStore.assertPathsUnused')(function* (
        filePaths: ReadonlyArray<string>,
      ) {
        const existing = yield* Effect.filter(
          filePaths.map((filePath) => path.resolve(filePath)),
          (resolved) => fs.exists(resolved).pipe(Effect.orElseSucceed(() => false)),
          { concurrency: 4 },
        );
        if (existing.length > 0) {
          return yield* existingFilesError(existing);
        }

        return undefined;
      });

      const writePrivateFileExclusive = Effect.fn('LocalFileStore.writePrivateFileExclusive')(
        function* (filePath: string, contents: string | Uint8Array) {
          const resolved = path.resolve(filePath);
          yield* assertPathsUnused([resolved]);

          const parentDir = path.dirname(resolved);
          yield* fs.makeDirectory(parentDir, { recursive: true }).pipe(
            Effect.mapError(
              () =>
                new CliOperatorError({
                  reason: 'backup_failed',
                  message: `Could not create directory "${parentDir}".`,
                }),
            ),
          );

          const bytes =
            typeof contents === 'string' ? new TextEncoder().encode(contents) : contents;
          yield* fs.writeFile(resolved, bytes, { flag: 'wx', mode: PRIVATE_FILE_MODE }).pipe(
            Effect.mapError(
              () =>
                new CliOperatorError({
                  reason: 'backup_failed',
                  message: `Failed to write private recovery file "${resolved}". If that file now exists, it is incomplete.`,
                }),
            ),
          );

          yield* fs.chmod(resolved, PRIVATE_FILE_MODE).pipe(Effect.ignore);
          return resolved;
        },
      );

      return { readConfigFile, readBackupRecord, assertPathsUnused, writePrivateFileExclusive };
    }),
  );

  /**
   * In-memory test double recording all writes and serving seeded config/backup fixtures.
   */
  static makeTest(options?: {
    readonly configFiles?: Readonly<Record<string, ConfigFileInput>> | undefined;
    readonly backupRecords?: Readonly<Record<string, BackupRecord>> | undefined;
    readonly existingPaths?: ReadonlySet<string> | undefined;
    readonly failWrites?: boolean | undefined;
    readonly failWritePaths?: ReadonlySet<string> | undefined;
  }): TestLocalFileStoreController {
    const writes: Array<RecordedFileWrite> = [];
    const writtenPaths = new Set<string>(options?.existingPaths ?? []);

    const layer = Layer.succeed(LocalFileStore, {
      readConfigFile: (filePath) => {
        const entry = options?.configFiles?.[filePath];
        if (entry === undefined) {
          return Effect.fail(
            new CliOperatorError({
              reason: 'validation_failed',
              message: `Test configuration file "${filePath}" not found.`,
            }),
          );
        }

        return Effect.succeed(entry);
      },
      readBackupRecord: (filePath) => {
        const entry = options?.backupRecords?.[filePath];
        if (entry === undefined) {
          return Effect.fail(
            new CliOperatorError({
              reason: 'rollback_blocked',
              message: `Test recovery record "${filePath}" not found.`,
            }),
          );
        }

        return Effect.succeed(entry);
      },
      assertPathsUnused: (filePaths) =>
        Effect.suspend(() => {
          const existing = filePaths.filter((filePath) => writtenPaths.has(filePath));
          return existing.length > 0 ? Effect.fail(existingFilesError(existing)) : Effect.void;
        }),
      writePrivateFileExclusive: (filePath, contents) => {
        if (options?.failWrites === true || options?.failWritePaths?.has(filePath)) {
          return Effect.fail(
            new CliOperatorError({
              reason: 'backup_failed',
              message: `Simulated disk write failure for "${filePath}".`,
            }),
          );
        }

        if (writtenPaths.has(filePath)) {
          return Effect.fail(existingFilesError([filePath]));
        }

        writtenPaths.add(filePath);
        const text = typeof contents === 'string' ? contents : new TextDecoder().decode(contents);
        writes.push({ path: filePath, content: text });
        return Effect.succeed(filePath);
      },
    });

    return { writes, layer };
  }
}
