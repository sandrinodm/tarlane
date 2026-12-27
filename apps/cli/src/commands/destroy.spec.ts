import { describe, expect, it } from '@effect/vitest';
import { Effect, Layer } from 'effect';

import type { TestConsoleOptions } from '../services/console.ts';
import type { TestDeploymentEngineOptions } from '../services/engine-test.ts';
import type { StageInspectionResult } from '../services/engine.ts';
import type { DestroyCommandOptions } from './destroy.ts';

import { CliOperatorError } from '../errors.ts';
import { CloudflareAuth } from '../services/auth.ts';
import { CloudflareOps } from '../services/cloudflare-ops.ts';
import { OperatorConsole } from '../services/console.ts';
import { DeploymentEngine } from '../services/engine.ts';
import { runDestroy } from './destroy.ts';

const ACCOUNT = '0123456789abcdef0123456789abcdef';

/**
 * A stage whose first install stopped before a deployment record was saved.
 */
const FAILED_INSTALL: StageInspectionResult = {
  kind: 'incomplete',
  stateStoreExists: true,
  presentResources: ['Registry', 'Artifacts'],
  missingResources: ['Web'],
  detail: 'interrupted deploy',
  stateFingerprint: 'fp-failed',
};

function setup(options?: {
  readonly console?: TestConsoleOptions;
  readonly engine?: Partial<TestDeploymentEngineOptions>;
  readonly contents?: NonNullable<Parameters<typeof CloudflareOps.makeTest>[0]>['storageContents'];
}) {
  const console = OperatorConsole.makeTest(options?.console);
  const engine = DeploymentEngine.makeTest({
    initialStages: { test: FAILED_INSTALL },
    ...options?.engine,
  });
  const ops = CloudflareOps.makeTest({ storageContents: options?.contents });
  const layer = Layer.mergeAll(
    console.layer,
    engine.layer,
    ops.layer,
    CloudflareAuth.layerTest({ accountId: ACCOUNT }),
  );
  return {
    console,
    engine,
    ops,
    run: (args: Partial<DestroyCommandOptions> = {}) =>
      runDestroy({ stage: 'test', ...args }).pipe(Effect.provide(layer)),
  };
}

describe('tarlane destroy', () => {
  it.effect('deletes a failed install after the stage name is typed', () =>
    Effect.gen(function* () {
      const { run, engine, console, ops } = setup({
        console: { interactive: true, textAnswers: ['test'] },
      });
      expect(yield* run()).toEqual({ destroyed: true });
      expect(engine.destroyedStages).toEqual(['test']);
      expect(console.stdout.join('\n')).toContain('[delete] Registry');
      expect(console.stdout.join('\n')).toContain(ACCOUNT);
      // Checked before the prompt and again after it.
      expect(ops.calls).toHaveLength(2);
    }),
  );

  it.effect('deletes nothing when the typed or passed name differs', () =>
    Effect.gen(function* () {
      const typed = setup({ console: { interactive: true, textAnswers: ['prod'] } });
      expect((yield* Effect.flip(typed.run())).reason).toBe('cancelled');
      const empty = setup({ console: { interactive: true } });
      expect((yield* Effect.flip(empty.run())).reason).toBe('cancelled');
      const passed = setup();
      expect((yield* Effect.flip(passed.run({ confirm: 'prod' }))).reason).toBe('cancelled');
      expect([typed, empty, passed].flatMap((s) => s.engine.destroyedStages)).toEqual([]);
    }),
  );

  it.effect('needs --confirm without a terminal', () =>
    Effect.gen(function* () {
      const { run, engine } = setup();
      const error = yield* Effect.flip(run({ nonInteractive: true }));
      expect(error.guidance).toContain('--confirm test');
      expect(engine.destroyedStages).toEqual([]);
      expect(yield* run({ nonInteractive: true, confirm: 'test' })).toEqual({ destroyed: true });
    }),
  );

  it.effect('previews without prompting or deleting', () =>
    Effect.gen(function* () {
      const { run, engine, console } = setup();
      expect(yield* run({ dryRun: true, confirm: 'test' })).toEqual({ destroyed: false });
      expect(engine.destroyedStages).toEqual([]);
      expect(console.stdout.at(-1)).toContain('nothing was deleted');
    }),
  );

  it.effect('never deletes a bucket with objects, even with --delete-data', () =>
    Effect.gen(function* () {
      const { run, engine } = setup({
        contents: { databaseRows: [], nonEmptyBuckets: ['tarlane-test-artifacts'] },
      });
      const error = yield* Effect.flip(run({ confirm: 'test', deleteData: true }));
      expect(error.reason).toBe('safety_blocked');
      expect(error.message).toContain('tarlane-test-artifacts');
      expect(engine.destroyedStages).toEqual([]);
    }),
  );

  it.effect('deletes a database with data only with --delete-data', () =>
    Effect.gen(function* () {
      const { run, engine } = setup({
        contents: { databaseRows: [{ table: 'npm_packages', count: 3 }], nonEmptyBuckets: [] },
      });
      const error = yield* Effect.flip(run({ confirm: 'test' }));
      expect(error.message).toContain('npm_packages: 3');
      expect(error.guidance).toContain('--delete-data');
      expect(engine.destroyedStages).toEqual([]);
      expect(yield* run({ confirm: 'test', deleteData: true })).toEqual({ destroyed: true });
    }),
  );

  it.effect('refuses storage that the saved state does not identify', () =>
    Effect.gen(function* () {
      const { run, engine } = setup({
        engine: { storage: { databaseIds: [], bucketNames: [], unidentified: ['D1 database'] } },
      });
      const error = yield* Effect.flip(run({ confirm: 'test' }));
      expect(error.message).toContain('D1 database');
      expect(error.message).not.toContain('R2 bucket');
      expect(engine.destroyedStages).toEqual([]);
      expect(yield* run({ confirm: 'test', deleteData: true })).toEqual({ destroyed: true });
    }),
  );

  it.effect('mentions an unidentified bucket next to database data and warns before deleting', () =>
    Effect.gen(function* () {
      const options = {
        engine: {
          storage: { databaseIds: ['d1'], bucketNames: [], unidentified: ['R2 bucket'] },
        },
        contents: { databaseRows: [{ table: 'users', count: 3 }], nonEmptyBuckets: [] },
      } satisfies Parameters<typeof setup>[0];
      const error = yield* Effect.flip(setup(options).run({ confirm: 'test' }));
      expect(error.message).toContain('users: 3');
      expect(error.message).toContain('R2 bucket');
      // A failed install has no deployment record, so `backup` can't export it.
      expect(error.guidance).not.toContain('tarlane backup');

      const accepted = setup(options);
      expect(yield* accepted.run({ confirm: 'test', deleteData: true })).toEqual({
        destroyed: true,
      });
      expect(accepted.console.stdout.join('\n')).toContain("doesn't identify the R2 bucket");
    }),
  );

  it.effect('names --confirm when there is no terminal to prompt in', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(setup().run());
      expect(error.guidance).toContain('--confirm test');
    }),
  );

  it.effect('stops when the storage check fails or the stage does not exist', () =>
    Effect.gen(function* () {
      const unreadable = setup({
        contents: new CliOperatorError({ reason: 'cloudflare_api_failed', message: 'HTTP 500' }),
      });
      const error = yield* Effect.flip(unreadable.run({ confirm: 'test', deleteData: true }));
      expect(error.reason).toBe('cloudflare_api_failed');
      const missing = setup();
      const absent = yield* Effect.flip(missing.run({ stage: 'other', confirm: 'other' }));
      expect(absent.reason).toBe('state_not_found');
      expect([unreadable, missing].flatMap((s) => s.engine.destroyedStages)).toEqual([]);
    }),
  );
});
