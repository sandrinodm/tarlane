import * as Cloudflare from '@alchemy.run/cloudflare';
import { describe, expect, it } from '@effect/vitest';
import * as Alchemy from 'alchemy';
import * as Provider from 'alchemy/Provider';
import * as State from 'alchemy/State';
import { Effect, Layer } from 'effect';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { CliOperatorError } from '../errors.ts';
import type { ResolvedCloudflareTarget } from './auth.ts';
import type { StageStorage } from './engine-destroy.ts';
import type { PersistedResourceRow } from './engine-state.ts';

import { TARLANE_LOGICAL_IDS, TARLANE_STACK_NAME } from '../stack/stack.ts';
import { makeAlchemyDir } from './alchemy-dir.ts';
import { assertStateOwnership, planAndDestroyStack, readStageStorage } from './engine-destroy.ts';
import { makeIsolatedAlchemistLayer } from './engine-runtime.ts';
import {
  ABSENT_STAGE_FINGERPRINT,
  computeStageStateFingerprint,
  readStageStateFromStore,
} from './engine-state.ts';

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const STAGE = 'test';
const { database: DATABASE, bucket: BUCKET, seedAdminUser: SEED } = TARLANE_LOGICAL_IDS;

const target: ResolvedCloudflareTarget = {
  accountId: ACCOUNT,
  authMethod: 'api_token',
  profileName: undefined,
  getAuthHeaders: Effect.die('unused'),
  getCloudflareProviderEnv: Effect.die('unused'),
};

function row(logicalId: string, attr?: unknown): PersistedResourceRow {
  return { fqn: logicalId, logicalId, attr };
}

/**
 * Saved state of one created resource.
 */
function savedResource(
  logicalId: string,
  resourceType: string,
  attr: object,
): State.CreatedResourceState {
  return {
    status: 'created',
    fqn: logicalId,
    logicalId,
    resourceType,
    namespace: undefined,
    instanceId: `${logicalId}-1`,
    providerVersion: 0,
    downstream: [],
    bindings: [],
    props: {},
    attr: { accountId: ACCOUNT, ...attr },
  };
}

const savedDatabase = savedResource(DATABASE, 'Cloudflare.D1Database', { databaseId: 'd1-new' });
const savedBucket = savedResource(BUCKET, 'Cloudflare.R2.Bucket', { bucketName: 'r2-1' });
const savedSeedAction: State.ActionState = {
  kind: 'action',
  status: 'ran',
  fqn: SEED,
  logicalId: SEED,
  namespace: undefined,
  actionType: SEED,
  input: {},
  inputHash: 'hash',
  output: {},
  downstream: [],
};

/**
 * Runs the real plan, review and apply steps over in-memory state, with providers that only record
 * what they delete.
 */
function setup(options?: { readonly failBucket?: boolean }) {
  const saved: Record<string, State.ResourceState> = {
    [DATABASE]: savedDatabase,
    [BUCKET]: savedBucket,
  };
  const memory = State.InMemoryService({ [TARLANE_STACK_NAME]: { [STAGE]: saved } });
  const deleted: Array<string> = [];
  const providers = Layer.mergeAll(
    Provider.succeed(Cloudflare.D1.Database, {
      reconcile: () => Effect.die('unused'),
      delete: ({ output }) => Effect.sync(() => void deleted.push(output.databaseId)),
    }),
    Provider.succeed(Cloudflare.R2.Bucket, {
      reconcile: () => Effect.die('unused'),
      delete: ({ output }) =>
        options?.failBucket === true
          ? Effect.die(new Error('BucketNotEmpty'))
          : Effect.sync(() => void deleted.push(output.bucketName)),
    }),
  );
  const stack = Alchemy.Stack(
    TARLANE_STACK_NAME,
    { providers, state: Layer.succeed(State.State, memory) },
    Effect.void,
  );
  const fingerprint = Effect.gen(function* () {
    const store = yield* yield* State.State;
    return computeStageStateFingerprint(yield* readStageStateFromStore(store, STAGE));
  }).pipe(Effect.provideService(State.State, memory));
  const run = (params?: {
    readonly review?: (storage: StageStorage) => Effect.Effect<boolean, CliOperatorError>;
    readonly expectedStateFingerprint?: string;
  }) =>
    Effect.gen(function* () {
      const store = yield* memory;
      yield* store.set({
        stack: TARLANE_STACK_NAME,
        stage: STAGE,
        fqn: SEED,
        value: savedSeedAction,
      });
      const alchemistCtx = yield* Layer.build(
        makeIsolatedAlchemistLayer(
          { CI: 'true', CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: 'fake' },
          yield* makeAlchemyDir,
        ),
      );
      return yield* planAndDestroyStack({
        target,
        stage: STAGE,
        stack,
        alchemistCtx,
        expectedStateFingerprint: params?.expectedStateFingerprint ?? (yield* fingerprint),
        review: (_plan, storage) => params?.review?.(storage) ?? Effect.succeed(true),
      });
    }).pipe(Effect.scoped);
  return { saved, deleted, fingerprint, run };
}

describe('readStageStorage', () => {
  it('separates saved, unidentified and missing storage', () => {
    const resources = [row(DATABASE, { databaseId: 'd1-uuid' }), row(BUCKET)];
    expect(readStageStorage({ output: undefined, resources })).toEqual({
      databaseIds: ['d1-uuid'],
      bucketNames: [],
      unidentified: ['R2 bucket'],
    });
    expect(readStageStorage({ output: undefined, resources: [] })).toEqual({
      databaseIds: [],
      bucketNames: [],
      unidentified: [],
    });
  });
});

describe('assertStateOwnership', () => {
  const expected = { accountId: ACCOUNT, stage: STAGE };

  it.effect('accepts the selected account in any letter case and rows without one', () =>
    assertStateOwnership(
      {
        output: { tarlane: { accountId: ACCOUNT, stage: STAGE } },
        resources: [row(DATABASE, { accountId: ACCOUNT.toUpperCase() }), row(BUCKET)],
      },
      expected,
    ),
  );

  it.effect.each([
    ['a Worker', { output: undefined, resources: [row('Web', { accountId: 'other' })] }],
    [
      'an older copy',
      { output: undefined, resources: [{ ...row(BUCKET), replacedAttrs: [{ accountId: 'x' }] }] },
    ],
    ['the record', { output: { tarlane: { accountId: 'other' } }, resources: [] }],
  ] as const)('refuses %s of another account', ([, snapshot]) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(assertStateOwnership(snapshot, expected));
      expect(error.reason).toBe('account_mismatch');
    }),
  );

  it.effect('refuses the record of another stage', () =>
    Effect.gen(function* () {
      const snapshot = { output: { tarlane: { stage: 'prod' } }, resources: [] };
      const error = yield* Effect.flip(assertStateOwnership(snapshot, expected));
      expect(error.reason).toBe('invalid_target');
    }),
  );
});

describe('planAndDestroyStack', () => {
  it.live('deletes every saved resource and the saved state', () =>
    Effect.gen(function* () {
      const { run, deleted, fingerprint } = setup();
      const { destroyed, plan } = yield* run();
      expect(destroyed).toBe(true);
      expect(deleted.toSorted()).toEqual(['d1-new', 'r2-1']);
      // The seed action isn't a cloud resource.
      expect(plan.summary.delete).toBe(2);
      expect(yield* fingerprint).toBe(ABSENT_STAGE_FINGERPRINT);
    }),
  );

  it.live('deletes nothing when the review declines', () =>
    Effect.gen(function* () {
      const { run, deleted } = setup();
      const { destroyed } = yield* run({ review: () => Effect.succeed(false) });
      expect(destroyed).toBe(false);
      expect(deleted).toEqual([]);
    }),
  );

  it.live('refuses state that changed since the inspection or during the review', () =>
    Effect.gen(function* () {
      const planned = setup();
      const early = yield* Effect.flip(planned.run({ expectedStateFingerprint: 'fp-inspected' }));
      expect(early.message).toContain('changed during planning');

      const reviewed = setup();
      const late = yield* Effect.flip(
        reviewed.run({
          review: () =>
            Effect.sync(() => {
              reviewed.saved.Web = savedResource('Web', 'Cloudflare.Worker', { workerName: 'web' });
              return true;
            }),
        }),
      );
      expect(late.message).toContain('changed during the review');
      expect([...planned.deleted, ...reviewed.deleted]).toEqual([]);
    }),
  );

  it.live('reviews and deletes the old copy of storage left by an interrupted replacement', () =>
    Effect.gen(function* () {
      const { run, saved, deleted } = setup();
      const old = savedResource(DATABASE, 'Cloudflare.D1Database', { databaseId: 'd1-old' });
      saved[DATABASE] = { ...savedDatabase, status: 'replaced', old, deleteFirst: false };
      const reviewed: Array<string> = [];
      yield* run({
        review: (storage) =>
          Effect.sync(() => {
            reviewed.push(...storage.databaseIds);
            return true;
          }),
      });
      expect(reviewed).toEqual(['d1-new', 'd1-old']);
      expect(deleted).toEqual(expect.arrayContaining(['d1-new', 'd1-old']));
    }),
  );

  it.live('keeps the state of resources that could not be deleted', () =>
    Effect.gen(function* () {
      const { run, saved } = setup({ failBucket: true });
      const error = yield* Effect.flip(run());
      expect(error.message).toContain('failed partway');
      expect(Object.keys(saved)).toEqual([BUCKET]);
    }),
  );

  it.live('neither reads .env nor writes files in the working directory', () => {
    const original = process.cwd();
    const directory = mkdtempSync(join(tmpdir(), 'tarlane-cwd-'));
    mkdirSync(join(directory, '.env'));
    process.chdir(directory);
    return Effect.gen(function* () {
      expect((yield* setup().run()).destroyed).toBe(true);
      expect(readdirSync(directory)).toEqual(['.env']);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          process.chdir(original);
          rmSync(directory, { recursive: true });
        }),
      ),
    );
  });
});
