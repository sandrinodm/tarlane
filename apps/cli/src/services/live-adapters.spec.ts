import { afterEach, beforeEach, describe, expect, it } from '@effect/vitest';
import { ProfileStore, ProfileStoreLive } from 'alchemy/Auth/Profile';
import * as Interaction from 'alchemy/Interaction';
import { PlatformServices } from 'alchemy/Util/PlatformServices';
import { ConfigProvider, Effect, Fiber, Layer } from 'effect';
import { FetchHttpClient, HttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { DeploymentRecord } from '../schemas.ts';
import type { ResolvedCloudflareTarget } from './auth.ts';
import type { PersistedResourceRow } from './engine-state.ts';

import { assertSafePlan } from '../policy/plan-safety.ts';
import { DEFAULT_EFFECTIVE_SETTINGS } from '../schemas.ts';
import { TARLANE_LOGICAL_IDS } from '../stack/stack.ts';
import {
  configureInteractiveProfile,
  formatCredentialsHeaders,
  readPinnedProfileEnvironment,
} from './auth-profile.ts';
import { CloudflareAuth } from './auth.ts';
import { CloudflareOps } from './cloudflare-ops.ts';
import { OperatorConsole } from './console.ts';
import {
  ABSENT_STAGE_FINGERPRINT,
  classifyPersistedStageState,
  computeStageStateFingerprint,
  extractPlannedResourceEntries,
  findPersistedRecordMismatches,
} from './engine-state.ts';
import { liveStateStoreWorkerExists } from './engine.ts';
import { HealthProber } from './prober.ts';

const ACCOUNT_A = '0123456789abcdef0123456789abcdef';
const ACCOUNT_B = 'fedcba9876543210fedcba9876543210';
const SHA_M1 = '1'.repeat(64);
const SHA_M2 = '2'.repeat(64);

function extractFetchUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') {
    return input;
  }

  if (input instanceof URL) {
    return input.toString();
  }

  return input.url;
}

function decodeFetchBody(rawBody: RequestInit['body']): string {
  if (typeof rawBody === 'string') {
    return rawBody;
  }

  if (rawBody instanceof Uint8Array) {
    return new TextDecoder().decode(rawBody);
  }

  return '';
}

function makeTarget(accountId: string, token = 'dummy-token-123'): ResolvedCloudflareTarget {
  return {
    accountId,
    authMethod: 'api_token',
    profileName: undefined,
    getAuthHeaders: Effect.succeed({ Authorization: `Bearer ${token}` }),
    getCloudflareProviderEnv: Effect.succeed({
      CI: 'true',
      CLOUDFLARE_ACCOUNT_ID: accountId,
      CLOUDFLARE_API_TOKEN: token,
    }),
  };
}

function makeStubFetchLayer(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  const fetchImpl: typeof fetch = (input, init) =>
    Promise.resolve(handler(extractFetchUrl(input), init));
  return FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchImpl)));
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeRecord(): DeploymentRecord {
  return {
    schemaVersion: 1,
    stackName: 'Tarlane',
    stage: 'prod',
    accountId: ACCOUNT_A,
    releaseVersion: '0.1.0',
    manifestSchemaVersion: 1,
    resources: {
      databaseId: 'd1-prod-uuid',
      databaseName: 'tarlane-prod-registry',
      bucketName: 'tarlane-prod-artifacts',
      downloadsDataset: 'tarlane_npm_prod_0123456789abcdef',
      npmWorkerName: 'tarlane-prod-npm',
      npmVersionId: 'ver-npm-1',
      dockerWorkerName: 'tarlane-prod-docker',
      dockerVersionId: 'ver-docker-1',
      webWorkerName: 'tarlane-prod-web',
      webVersionId: 'ver-web-1',
    },
    urls: {
      web: 'https://tarlane.example.com',
      npmRegistry: 'https://npm.tarlane.example.com',
      dockerRegistry: 'https://docker.tarlane.example.com',
    },
    settings: {
      ...DEFAULT_EFFECTIVE_SETTINGS,
      adminEmail: 'admin@example.com',
      githubClientId: 'gh-client',
    },
    enabledProviders: ['github'],
    requiredSecrets: ['GITHUB_CLIENT_SECRET'],
    migrations: [{ name: '20260505090502_initial.sql', sha256: SHA_M1 }],
    onboarding: {
      status: 'configured',
      domainMode: 'workers_dev',
      adminSeedConfigured: true,
    },
  };
}

describe('live CloudflareOps and state store checks over stubbed Fetch', () => {
  it.effect(
    'checks Worker /settings bindings (DB, BUCKET, required bindings) and fails when a Worker has the wrong BUCKET',
    () =>
      Effect.gen(function* () {
        const requests: Array<string> = [];
        const target = makeTarget(ACCOUNT_A);
        const record = makeRecord();

        const stubLayer = CloudflareOps.layerLive.pipe(
          Layer.provide(
            makeStubFetchLayer((url, init) => {
              requests.push(`${init?.method ?? 'GET'} ${url}`);
              if (url.endsWith(`/d1/database/${record.resources.databaseId}`)) {
                return jsonResponse({
                  success: true,
                  result: { uuid: record.resources.databaseId },
                });
              }

              if (url.endsWith(`/r2/buckets/${record.resources.bucketName}`)) {
                return jsonResponse({
                  success: true,
                  result: { name: record.resources.bucketName },
                });
              }

              if (url.endsWith(`/workers/scripts/${record.resources.npmWorkerName}/settings`)) {
                return jsonResponse({
                  success: true,
                  result: {
                    bindings: [
                      { type: 'd1', name: 'DB', id: record.resources.databaseId },
                      {
                        type: 'r2_bucket',
                        name: 'BUCKET',
                        bucket_name: record.resources.bucketName,
                      },
                      { type: 'secret_text', name: 'OIDC_REPLAY_HASH_SECRET' },
                      {
                        type: 'analytics_engine',
                        name: 'DOWNLOADS',
                        dataset: record.resources.downloadsDataset,
                      },
                    ],
                  },
                });
              }

              if (url.endsWith(`/workers/scripts/${record.resources.dockerWorkerName}/settings`)) {
                return jsonResponse({
                  success: true,
                  result: {
                    bindings: [
                      { type: 'd1', name: 'DB', id: record.resources.databaseId },
                      { type: 'r2_bucket', name: 'BUCKET', bucket_name: 'wrong-bucket-name' },
                    ],
                  },
                });
              }

              if (url.endsWith(`/workers/scripts/${record.resources.webWorkerName}/settings`)) {
                return jsonResponse({
                  success: true,
                  result: {
                    bindings: [
                      { type: 'd1', name: 'DB', id: record.resources.databaseId },
                      {
                        type: 'r2_bucket',
                        name: 'BUCKET',
                        bucket_name: record.resources.bucketName,
                      },
                      { type: 'secret_text', name: 'SESSION_SECRET' },
                      { type: 'secret_text', name: 'GITHUB_CLIENT_SECRET' },
                    ],
                  },
                });
              }

              return jsonResponse({ success: false }, 404);
            }),
          ),
        );
        const verification = yield* Effect.gen(function* () {
          const ops = yield* CloudflareOps;
          return yield* ops.verifyLiveStorage({
            target,
            databaseId: record.resources.databaseId,
            bucketName: record.resources.bucketName,
            downloadsDataset: record.resources.downloadsDataset,
            workerNames: {
              npm: record.resources.npmWorkerName,
              docker: record.resources.dockerWorkerName,
              web: record.resources.webWorkerName,
            },
            requiredSecrets: record.requiredSecrets,
          });
        }).pipe(Effect.provide(stubLayer));

        expect(requests.some((r) => r.includes('/workers/scripts/tarlane-prod-npm/settings'))).toBe(
          true,
        );
        expect(
          requests.some((r) => r.includes('/workers/scripts/tarlane-prod-docker/settings')),
        ).toBe(true);
        expect(requests.some((r) => r.includes('/workers/scripts/tarlane-prod-web/settings'))).toBe(
          true,
        );
        expect(verification.databaseExists).toBe(true);
        expect(verification.bucketExists).toBe(false);
        expect(verification.missingResources.join('\n')).toContain('wrong-bucket-name');
      }),
  );

  it.effect(
    'queries live D1 __alchemy_migrations via POST /query and rejects split Worker active traffic',
    () =>
      Effect.gen(function* () {
        const target = makeTarget(ACCOUNT_A);
        let capturedSql = '';

        const stubLayer = CloudflareOps.layerLive.pipe(
          Layer.provide(
            makeStubFetchLayer((url, init) => {
              if (url.endsWith('/d1/database/d1-prod-uuid/query')) {
                capturedSql = decodeFetchBody(init?.body);
                return jsonResponse({
                  success: true,
                  result: [
                    {
                      success: true,
                      results: [
                        { name: '20260505090502_initial.sql', hash: SHA_M1 },
                        { name: '20261212220000_extra.sql', hash: SHA_M2 },
                      ],
                    },
                  ],
                });
              }

              if (url.includes('/deployments')) {
                return jsonResponse({
                  success: true,
                  result: {
                    deployments: [
                      {
                        versions: [
                          { version_id: 'ver-a', percentage: 50 },
                          { version_id: 'ver-b', percentage: 50 },
                        ],
                      },
                    ],
                  },
                });
              }

              return jsonResponse({ success: false }, 404);
            }),
          ),
        );
        const migrations = yield* Effect.gen(function* () {
          const ops = yield* CloudflareOps;
          return yield* ops.listAppliedMigrations({ target, databaseId: 'd1-prod-uuid' });
        }).pipe(Effect.provide(stubLayer));

        expect(capturedSql).toContain('SELECT name, hash FROM __alchemy_migrations ORDER BY id');
        expect(migrations).toEqual([
          { name: '20260505090502_initial.sql', sha256: SHA_M1 },
          { name: '20261212220000_extra.sql', sha256: SHA_M2 },
        ]);

        const splitErr = yield* Effect.flip(
          Effect.gen(function* () {
            const ops = yield* CloudflareOps;
            return yield* ops.getWorkerActiveVersions({
              target,
              workerNames: { npm: 'n', docker: 'd', web: 'w' },
            });
          }).pipe(Effect.provide(stubLayer)),
        );
        expect(splitErr.reason).toBe('backup_failed');
        expect(splitErr.message).toContain('split');
      }),
  );

  it.effect(
    'treats ONLY HTTP 404 as absent state store and fails closed on 500, 429, and 302 redirects',
    () =>
      Effect.gen(function* () {
        const target = makeTarget(ACCOUNT_A);
        for (const status of [500, 429, 302]) {
          const layer = makeStubFetchLayer(
            () =>
              new Response('', {
                status,
                headers: status === 302 ? { location: 'https://evil.example' } : {},
              }),
          );
          const err = yield* Effect.flip(
            Effect.gen(function* () {
              const client = yield* HttpClient.HttpClient;
              return yield* liveStateStoreWorkerExists(client, target);
            }).pipe(Effect.provide(layer)),
          );
          expect(err.reason).toBe('state_error');
        }

        const absent = yield* Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient;
          return yield* liveStateStoreWorkerExists(client, target);
        }).pipe(Effect.provide(makeStubFetchLayer(() => jsonResponse({ success: false }, 404))));
        expect(absent).toBe(false);

        const present = yield* Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient;
          return yield* liveStateStoreWorkerExists(client, target);
        }).pipe(Effect.provide(makeStubFetchLayer(() => jsonResponse({ success: true }, 200))));
        expect(present).toBe(true);
      }),
  );
});

describe('canonical stage fingerprinting, lifecycle statuses, and native plan binding checks', () => {
  it.effect(
    'produces identical fingerprints for inspect vs plan, accepts action status "ran", and catches critical binding drift in native plan',
    () =>
      Effect.gen(function* () {
        const record = makeRecord();
        const rows: Array<PersistedResourceRow> = [
          {
            fqn: TARLANE_LOGICAL_IDS.database,
            logicalId: TARLANE_LOGICAL_IDS.database,
            kind: 'resource',
            status: 'created',
            instanceId: 'inst-db',
            attr: {
              databaseId: record.resources.databaseId,
              databaseName: record.resources.databaseName,
            },
          },
          {
            fqn: TARLANE_LOGICAL_IDS.bucket,
            logicalId: TARLANE_LOGICAL_IDS.bucket,
            kind: 'resource',
            status: 'created',
            instanceId: 'inst-r2',
            attr: { bucketName: record.resources.bucketName },
          },
          {
            fqn: TARLANE_LOGICAL_IDS.oidcReplayHashSecret,
            logicalId: TARLANE_LOGICAL_IDS.oidcReplayHashSecret,
            kind: 'resource',
            status: 'created',
            instanceId: 'inst-oidc',
          },
          {
            fqn: TARLANE_LOGICAL_IDS.sessionSecret,
            logicalId: TARLANE_LOGICAL_IDS.sessionSecret,
            kind: 'resource',
            status: 'created',
            instanceId: 'inst-sess',
          },
          {
            fqn: TARLANE_LOGICAL_IDS.npmRegistry,
            logicalId: TARLANE_LOGICAL_IDS.npmRegistry,
            kind: 'resource',
            status: 'updated',
            instanceId: 'inst-npm',
            attr: { workerName: record.resources.npmWorkerName, versionId: 'ver-npm-1' },
          },
          {
            fqn: TARLANE_LOGICAL_IDS.dockerRegistry,
            logicalId: TARLANE_LOGICAL_IDS.dockerRegistry,
            kind: 'resource',
            status: 'updated',
            instanceId: 'inst-docker',
            attr: { workerName: record.resources.dockerWorkerName, versionId: 'ver-docker-1' },
          },
          {
            fqn: TARLANE_LOGICAL_IDS.web,
            logicalId: TARLANE_LOGICAL_IDS.web,
            kind: 'resource',
            status: 'updated',
            instanceId: 'inst-web',
            attr: { workerName: record.resources.webWorkerName, versionId: 'ver-web-1' },
          },
          {
            fqn: TARLANE_LOGICAL_IDS.seedAdminUser,
            logicalId: TARLANE_LOGICAL_IDS.seedAdminUser,
            kind: 'action',
            status: 'ran',
          },
        ];
        const snapshot = { output: { tarlane: record }, resources: rows };
        const classified = classifyPersistedStageState(snapshot);
        expect(classified.kind).toBe('installed');
        if (classified.kind !== 'installed') {
          return yield* Effect.fail('Expected installed classification');
        }

        const recomputed = computeStageStateFingerprint(snapshot);
        expect(classified.stateFingerprint).toBe(recomputed);
        expect(recomputed).not.toBe(ABSENT_STAGE_FINGERPRINT);
        expect(
          findPersistedRecordMismatches({
            record,
            expectedAccountId: ACCOUNT_A,
            expectedStage: 'prod',
            resources: rows,
          }),
        ).toEqual([]);

        const runningRows: Array<PersistedResourceRow> = [];
        for (const row of rows) {
          if (row.logicalId === TARLANE_LOGICAL_IDS.seedAdminUser) {
            runningRows.push({
              fqn: row.fqn,
              logicalId: row.logicalId,
              kind: row.kind,
              status: 'running',
            });
          } else {
            runningRows.push(row);
          }
        }

        expect(
          classifyPersistedStageState({ output: { tarlane: record }, resources: runningRows }).kind,
        ).toBe('incomplete');

        const plannedEntries = extractPlannedResourceEntries({
          resources: [
            {
              fqn: 'Web',
              logicalId: 'Web',
              resourceType: 'Cloudflare.Worker',
              action: 'update',
            },
          ],
          native: {
            resources: {
              Web: {
                bindings: [],
                state: {
                  props: {
                    env: {
                      DB: { databaseId: 'd1-prod-uuid' },
                      BUCKET: { bucketName: 'tarlane-prod-artifacts' },
                    },
                  },
                },
                props: {
                  env: {
                    DB: { databaseId: 'd1-prod-uuid' },
                    BUCKET: { bucketName: 'tarlane-different-bucket' },
                  },
                },
              },
            },
            deletions: {},
          },
        });
        expect(plannedEntries[0]?.changedBindings).toEqual(['BUCKET']);

        const blocked = yield* Effect.flip(
          assertSafePlan({
            plan: {
              stackName: 'Tarlane',
              stage: 'prod',
              summary: {
                create: 0,
                update: 1,
                adopted: 0,
                replace: 0,
                delete: 0,
                orphaned: 0,
                run: 0,
                noop: 6,
              },
              resources: plannedEntries,
              stateFingerprint: recomputed,
            },
            isExistingDeployment: true,
            expectedStateFingerprint: recomputed,
          }),
        );
        expect(blocked.reason).toBe('safety_blocked');
        expect(blocked.message).toContain('BUCKET');
        return undefined;
      }),
  );
});

/**
 * Serves healthy storage and Worker settings, except for the npm Worker, which answers `npmStatus`.
 * The dashboard never binds `ANALYTICS_API_TOKEN`.
 */
function verifyWithNpmStatus(npmStatus: number, analyticsAccountConfigured?: boolean) {
  const { resources } = makeRecord();
  const storage = [
    { type: 'd1', name: 'DB', id: resources.databaseId },
    { type: 'r2_bucket', name: 'BUCKET', bucket_name: resources.bucketName },
  ];
  const npmBindings = [
    ...storage,
    { type: 'secret_text', name: 'OIDC_REPLAY_HASH_SECRET' },
    { type: 'analytics_engine', name: 'DOWNLOADS', dataset: resources.downloadsDataset },
    { type: 'secret_text', name: 'ANALYTICS_API_TOKEN' },
  ];
  const layer = CloudflareOps.layerLive.pipe(
    Layer.provide(
      makeStubFetchLayer((url) => {
        if (url.endsWith(`/${resources.npmWorkerName}/settings`)) {
          return jsonResponse({ success: true, result: { bindings: npmBindings } }, npmStatus);
        }

        const bindings = url.includes(resources.webWorkerName)
          ? [...storage, { type: 'secret_text', name: 'SESSION_SECRET' }]
          : storage;
        return jsonResponse({ success: true, result: { bindings } });
      }),
    ),
  );
  return Effect.gen(function* () {
    const ops = yield* CloudflareOps;
    return yield* ops.verifyLiveStorage({
      target: makeTarget(ACCOUNT_A),
      databaseId: resources.databaseId,
      bucketName: resources.bucketName,
      downloadsDataset: resources.downloadsDataset,
      workerNames: {
        npm: resources.npmWorkerName,
        docker: resources.dockerWorkerName,
        web: resources.webWorkerName,
      },
      requiredSecrets: ['ANALYTICS_API_TOKEN'],
      analyticsAccountConfigured,
    });
  }).pipe(Effect.provide(layer));
}

/**
 * Probes a stubbed endpoint once with the live prober.
 */
function probe(respond: () => Response) {
  return Effect.gen(function* () {
    const prober = yield* HealthProber;
    return yield* prober.probeUrl('https://npm.tarlane.example.com/-/ping');
  }).pipe(Effect.provide(HealthProber.layerLive.pipe(Layer.provide(makeStubFetchLayer(respond)))));
}

describe('live Worker checks and R2 inventory limits', () => {
  it.effect('reports a missing Worker as an issue without blaming D1 or R2', () =>
    Effect.gen(function* () {
      const missing = yield* verifyWithNpmStatus(404, false);
      expect(missing).toEqual({
        databaseExists: true,
        bucketExists: true,
        missingResources: ['Worker tarlane-prod-npm (npm) does not exist in Cloudflare'],
        missingWorkers: ['Worker tarlane-prod-npm (npm) does not exist in Cloudflare'],
      });
    }),
  );

  it.effect.each([401, 403, 429, 500, 302])(
    'fails closed when Worker settings answer HTTP %s',
    (status) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(verifyWithNpmStatus(status, false));
        expect(error.reason).toBe(
          status === 401 || status === 403 ? 'auth_failed' : 'cloudflare_api_failed',
        );
      }),
  );

  it.effect('expects the analytics token on the dashboard only with an account ID', () =>
    Effect.gen(function* () {
      expect((yield* verifyWithNpmStatus(200, false)).missingResources).toEqual([]);
      expect((yield* verifyWithNpmStatus(200, true)).missingResources).toEqual([
        'Worker tarlane-prod-web (web) missing required secret binding ANALYTICS_API_TOKEN',
      ]);
    }),
  );

  /**
   * Inventories a bucket with `pageCount` single-object pages and counts the requests.
   */
  const inventoryPages = Effect.fnUntraced(function* (pageCount: number, withCursor = true) {
    let requests = 0;
    const layer = CloudflareOps.layerLive.pipe(
      Layer.provide(
        makeStubFetchLayer(() => {
          requests += 1;
          const more = requests < pageCount;
          return jsonResponse({
            success: true,
            result: [{ key: `object-${requests}`, size: 1 }],
            result_info: {
              is_truncated: more,
              cursor: more && withCursor ? `cursor-${requests}` : null,
            },
          });
        }),
      ),
    );
    const inventory = yield* Effect.gen(function* () {
      const ops = yield* CloudflareOps;
      return yield* ops.inventoryR2Bucket({ target: makeTarget(ACCOUNT_A), bucketName: 'bucket' });
    }).pipe(Effect.provide(layer));
    return { requests, objectCount: inventory.objectCount, truncated: inventory.truncated };
  });

  it.effect('stops the R2 inventory after 20 pages and marks it truncated', () =>
    Effect.gen(function* () {
      expect(yield* inventoryPages(25)).toEqual({ requests: 20, objectCount: 20, truncated: true });
      expect(yield* inventoryPages(20)).toEqual({
        requests: 20,
        objectCount: 20,
        truncated: false,
      });
      expect(yield* inventoryPages(2, false)).toEqual({
        requests: 1,
        objectCount: 1,
        truncated: true,
      });
    }),
  );
});

describe('live health prober', () => {
  it.effect('returns status, headers and body of a complete response', () =>
    Effect.gen(function* () {
      const result = yield* probe(() => jsonResponse({ code: 'E_AUTH_REQUIRED' }, 401));
      expect(result.status).toBe(401);
      expect(result.headers['content-type']).toBe('application/json');
      expect(result.body).toBe('{"code":"E_AUTH_REQUIRED"}');
      expect(result.transportError).toBeUndefined();

      const empty = yield* probe(() => new Response(null, { status: 204 }));
      expect(empty.status).toBe(204);
      expect(empty.body).toBe('');
      expect(empty.transportError).toBeUndefined();
    }),
  );

  it.effect('times out when the body stalls after the headers', () =>
    Effect.gen(function* () {
      let cancelled = false;
      const fiber = yield* Effect.forkChild(
        probe(
          () =>
            new Response(
              new ReadableStream({
                start: (controller) => {
                  controller.enqueue(new TextEncoder().encode('partial'));
                },
                cancel: () => {
                  cancelled = true;
                },
              }),
            ),
        ),
      );
      yield* TestClock.adjust('15 seconds');
      const result = yield* Fiber.join(fiber);
      expect(result.status).toBeUndefined();
      expect(result.transportError).toBeDefined();
      expect(cancelled).toBe(true);
    }),
  );

  it.effect('stops reading an endless body once enough text arrived', () =>
    Effect.gen(function* () {
      let chunks = 0;
      let cancelled = false;
      const result = yield* probe(
        () =>
          new Response(
            new ReadableStream({
              pull: (controller) => {
                chunks += 1;
                controller.enqueue(new TextEncoder().encode('x'.repeat(1024)));
              },
              cancel: () => {
                cancelled = true;
              },
            }),
          ),
      );
      expect(result.status).toBe(200);
      expect(result.body).toHaveLength(4096);
      expect(chunks).toBeLessThan(10);
      expect(cancelled).toBe(true);
    }),
  );
});

describe('migration evidence from persisted state', () => {
  const record = makeRecord();
  const hashes = { '20260505090502_initial.sql': SHA_M1, '20261212220000_extra.sql': SHA_M2 };

  /**
   * Classifies a complete stage whose database row has the given status and attributes.
   */
  function classifyWithDatabaseRow(status: string, attr: PersistedResourceRow['attr']) {
    const resources = Object.values(TARLANE_LOGICAL_IDS).map((logicalId): PersistedResourceRow =>
      logicalId === TARLANE_LOGICAL_IDS.database
        ? { fqn: logicalId, logicalId, kind: 'resource', status, attr }
        : { fqn: logicalId, logicalId, kind: 'resource', status: 'updated' },
    );
    return classifyPersistedStageState({ output: { tarlane: record }, resources });
  }

  it('reads applied hashes from finished and interrupted database rows', () => {
    const attr = { databaseId: 'db-1', accountId: ACCOUNT_A, migrationsHashes: hashes };
    expect(classifyWithDatabaseRow('updated', attr)).toMatchObject({
      kind: 'installed',
      migrationEvidence: { databaseId: 'db-1', phase: 'settled', migrationHashes: hashes },
    });
    expect(classifyWithDatabaseRow('updating', attr)).toMatchObject({
      kind: 'incomplete',
      migrationEvidence: { databaseId: 'db-1', phase: 'updating', migrationHashes: hashes },
    });
  });

  it.each([
    ['replacing', { databaseId: 'db-1', accountId: ACCOUNT_A, migrationsHashes: hashes }],
    ['updated', { databaseId: 'db-1', migrationsHashes: hashes }],
    ['updated', { databaseId: 'db-1', accountId: ACCOUNT_A }],
    ['updated', { databaseId: 'db-1', accountId: ACCOUNT_A, migrationsHashes: { a: 1 } }],
  ])('ignores a %s row with attributes %j', (status, attr) => {
    const classified = classifyWithDatabaseRow(status, attr);
    expect('migrationEvidence' in classified && classified.migrationEvidence).toBeFalsy();
  });

  it('changes the stage fingerprint when only the applied migrations advance', () => {
    const fingerprints = [{ '20260505090502_initial.sql': SHA_M1 }, hashes].map(
      (migrationsHashes) => {
        const classified = classifyWithDatabaseRow('updated', {
          databaseId: 'db-1',
          accountId: ACCOUNT_A,
          migrationsHashes,
        });
        return 'stateFingerprint' in classified ? classified.stateFingerprint : undefined;
      },
    );
    expect(fingerprints[0]).toBeDefined();
    expect(fingerprints[0]).not.toBe(fingerprints[1]);
  });
});

interface SavedAuthEnv {
  HOME: string | undefined;
  XDG_CONFIG_HOME: string | undefined;
  ALCHEMY_HOME: string | undefined;
  ALCHEMY_PROFILE: string | undefined;
  CLOUDFLARE_API_TOKEN: string | undefined;
  CLOUDFLARE_ACCOUNT_ID: string | undefined;
}

function makeScriptedInteractionLayer(answers: {
  readonly select?: ReadonlyArray<string>;
  readonly password?: ReadonlyArray<string>;
  readonly text?: ReadonlyArray<string>;
  readonly cancelOnSelect?: boolean;
}) {
  const selectQueue = [...(answers.select ?? [])];
  const passwordQueue = [...(answers.password ?? [])];
  const textQueue = [...(answers.text ?? [])];
  const calls: Array<string> = [];
  const base = Interaction.makeNonInteractive({ json: true });
  const service: Interaction.Interaction['Service'] = {
    ...base,
    prompt: {
      ...base.prompt,
      select: <Value>(options: Interaction.SelectOptions<Value>) => {
        calls.push(`select:${options.message}`);
        if (answers.cancelOnSelect === true) {
          return Effect.fail(new Interaction.TerminalCancelled());
        }

        const next = selectQueue.shift();
        if (next === undefined) {
          return Effect.fail(new Interaction.TerminalCancelled());
        }

        const matched = options.options.find((choice) => choice.value === next);
        if (matched === undefined) {
          return Effect.fail(new Interaction.TerminalCancelled());
        }

        return Effect.succeed(matched.value);
      },
      password: (options) => {
        calls.push(`password:${options.message}`);
        const next = passwordQueue.shift();
        if (next === undefined) {
          return Effect.fail(new Interaction.TerminalCancelled());
        }

        return Effect.succeed(next);
      },
      text: (options) => {
        calls.push(`text:${options.message}`);
        const next = textQueue.shift();
        if (next === undefined) {
          return Effect.fail(new Interaction.TerminalCancelled());
        }

        return Effect.succeed(next);
      },
    },
  };
  return {
    calls,
    layer: Layer.succeed(Interaction.Interaction, service),
  };
}

describe('live CloudflareAuth profile pinning, defect mapping, and interactive session token', () => {
  let tempHome = '';
  let savedEnv: SavedAuthEnv = {
    HOME: undefined,
    XDG_CONFIG_HOME: undefined,
    ALCHEMY_HOME: undefined,
    ALCHEMY_PROFILE: undefined,
    CLOUDFLARE_API_TOKEN: undefined,
    CLOUDFLARE_ACCOUNT_ID: undefined,
  };

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), 'tarlane-auth-test-'));
    savedEnv = {
      HOME: process.env.HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      ALCHEMY_HOME: process.env.ALCHEMY_HOME,
      ALCHEMY_PROFILE: process.env.ALCHEMY_PROFILE,
      CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
      CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
    };
    process.env.HOME = tempHome;
    process.env.XDG_CONFIG_HOME = join(tempHome, '.config');
    delete process.env.ALCHEMY_HOME;
    delete process.env.ALCHEMY_PROFILE;
    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }

    if (tempHome.length > 0) {
      rmSync(tempHome, { force: true, recursive: true });
    }
  });

  it.live(
    'pins explicit --profile to the matching Alchemy profile, catches CredentialsUnavailable defects, and supports zero-persistence interactive token entry',
    () =>
      Effect.gen(function* () {
        const emptyConsole = OperatorConsole.makeTest({ interactive: false });
        const authLayerEmpty = CloudflareAuth.layerLive.pipe(Layer.provide(emptyConsole.layer));
        const unauthErr = yield* Effect.flip(
          Effect.gen(function* () {
            const auth = yield* CloudflareAuth;
            return yield* auth.resolveTarget({ interactive: false });
          }).pipe(
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnv({ env: {} }),
            ),
            Effect.provide(authLayerEmpty),
          ),
        );
        expect(unauthErr.reason).toBe('auth_failed');

        const sessionConsole = OperatorConsole.makeTest({
          interactive: true,
          selectAnswers: ['session_token'],
          secretAnswers: ['disposable-session-token-99'],
          textAnswers: [ACCOUNT_A],
        });
        const sessionTarget = yield* Effect.gen(function* () {
          const auth = yield* CloudflareAuth;
          return yield* auth.resolveTarget({ interactive: true });
        }).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
          Effect.provide(CloudflareAuth.layerLive.pipe(Layer.provide(sessionConsole.layer))),
        );
        expect(sessionTarget.accountId).toBe(ACCOUNT_A);
        expect(sessionTarget.authMethod).toBe('api_token');
        expect(yield* sessionTarget.getAuthHeaders).toEqual({
          Authorization: 'Bearer disposable-session-token-99',
        });
        expect(yield* sessionTarget.getCloudflareProviderEnv).toEqual({
          CI: 'true',
          CLOUDFLARE_ACCOUNT_ID: ACCOUNT_A,
          CLOUDFLARE_API_TOKEN: 'disposable-session-token-99',
        });

        yield* Effect.gen(function* () {
          const profiles = yield* ProfileStore;
          yield* profiles.ensureProfile('default');
          yield* profiles.setProviderConfig('default', 'Cloudflare', {
            method: 'stored',
            credentialType: 'apiToken',
            apiToken: 'dummy-token-default-A',
            accountId: ACCOUNT_A,
          });
          yield* profiles.createProfile('example');
          yield* profiles.setProviderConfig('example', 'Cloudflare', {
            method: 'stored',
            credentialType: 'apiToken',
            apiToken: 'dummy-token-example-B',
            accountId: ACCOUNT_B,
          });
        }).pipe(Effect.provide(ProfileStoreLive.pipe(Layer.provide(PlatformServices))));

        const defaultResolved = yield* Effect.gen(function* () {
          const auth = yield* CloudflareAuth;
          return yield* auth.resolveTarget({ interactive: false });
        }).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
          Effect.provide(authLayerEmpty),
        );
        expect(defaultResolved.accountId).toBe(ACCOUNT_A);
        expect(defaultResolved.profileName).toBe('default');
        expect(yield* defaultResolved.getAuthHeaders).toEqual({
          Authorization: 'Bearer dummy-token-default-A',
        });

        const exampleResolved = yield* Effect.gen(function* () {
          const auth = yield* CloudflareAuth;
          return yield* auth.resolveTarget({ profile: 'example', interactive: false });
        }).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
          Effect.provide(authLayerEmpty),
        );
        expect(exampleResolved.accountId).toBe(ACCOUNT_B);
        expect(exampleResolved.profileName).toBe('example');
        expect(yield* exampleResolved.getAuthHeaders).toEqual({
          Authorization: 'Bearer dummy-token-example-B',
        });
        expect(yield* exampleResolved.getCloudflareProviderEnv).toEqual({
          CI: 'true',
          ALCHEMY_PROFILE: 'example',
          CLOUDFLARE_ACCOUNT_ID: ACCOUNT_B,
          CLOUDFLARE_API_TOKEN: 'dummy-token-example-B',
        });

        const tokenOnlyResolved = yield* Effect.gen(function* () {
          const auth = yield* CloudflareAuth;
          return yield* auth.resolveTarget({
            requestedAccountId: ACCOUNT_A,
            interactive: false,
          });
        }).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({ env: { CLOUDFLARE_API_TOKEN: 'ci-token-only-123' } }),
          ),
          Effect.provide(authLayerEmpty),
        );
        expect(tokenOnlyResolved.accountId).toBe(ACCOUNT_A);
        expect(yield* tokenOnlyResolved.getCloudflareProviderEnv).toEqual({
          CI: 'true',
          CLOUDFLARE_ACCOUNT_ID: ACCOUNT_A,
          CLOUDFLARE_API_TOKEN: 'ci-token-only-123',
        });
      }),
  );

  it.live(
    'configures default, new named, and multi-provider profiles via pinned CloudflareAuthProvider without overwriting existing connections or creating empty cancelled profiles',
    () =>
      Effect.gen(function* () {
        const defaultInteraction = makeScriptedInteractionLayer({
          select: ['stored', 'apiToken'],
          password: ['dummy-default-saved-token'],
          text: [ACCOUNT_A],
        });
        yield* configureInteractiveProfile('default', defaultInteraction.layer);
        const defaultEnv = yield* readPinnedProfileEnvironment('default');
        expect(defaultEnv.accountId).toBe(ACCOUNT_A);
        expect(formatCredentialsHeaders(defaultEnv.creds)).toEqual({
          Authorization: 'Bearer dummy-default-saved-token',
        });

        const stagingInteraction = makeScriptedInteractionLayer({
          select: ['stored', 'apiToken'],
          password: ['dummy-staging-saved-token'],
          text: [ACCOUNT_B],
        });
        yield* configureInteractiveProfile('staging', stagingInteraction.layer);
        const stagingEnv = yield* readPinnedProfileEnvironment('staging');
        expect(stagingEnv.accountId).toBe(ACCOUNT_B);
        expect(formatCredentialsHeaders(stagingEnv.creds)).toEqual({
          Authorization: 'Bearer dummy-staging-saved-token',
        });

        yield* Effect.gen(function* () {
          const profiles = yield* ProfileStore;
          yield* profiles.createProfile('multi');
          yield* profiles.setProviderConfig('multi', 'OtherProvider', {
            method: 'stored',
            marker: 'keep-me',
          });
        }).pipe(Effect.provide(ProfileStoreLive.pipe(Layer.provide(PlatformServices))));

        const multiInteraction = makeScriptedInteractionLayer({
          select: ['stored', 'apiToken'],
          password: ['dummy-multi-saved-token'],
          text: [ACCOUNT_A],
        });
        yield* configureInteractiveProfile('multi', multiInteraction.layer);
        const multiProfile = yield* Effect.gen(function* () {
          const profiles = yield* ProfileStore;
          return yield* profiles.getProfile('multi');
        }).pipe(Effect.provide(ProfileStoreLive.pipe(Layer.provide(PlatformServices))));
        expect(multiProfile?.providers.OtherProvider).toEqual({
          method: 'stored',
          marker: 'keep-me',
        });
        const multiEnv = yield* readPinnedProfileEnvironment('multi');
        expect(multiEnv.accountId).toBe(ACCOUNT_A);

        const overwriteInteraction = makeScriptedInteractionLayer({
          select: ['stored', 'apiToken'],
          password: ['should-never-be-written'],
          text: [ACCOUNT_B],
        });
        const overwriteErr = yield* Effect.flip(
          configureInteractiveProfile('default', overwriteInteraction.layer),
        );
        expect(overwriteErr.reason).toBe('auth_failed');
        expect(overwriteErr.message).toContain('already has a Cloudflare connection configured');
        expect(overwriteInteraction.calls).toEqual([]);
        const defaultAfterRefusal = yield* readPinnedProfileEnvironment('default');
        expect(defaultAfterRefusal.accountId).toBe(ACCOUNT_A);
        expect(formatCredentialsHeaders(defaultAfterRefusal.creds)).toEqual({
          Authorization: 'Bearer dummy-default-saved-token',
        });

        const cancelInteraction = makeScriptedInteractionLayer({ cancelOnSelect: true });
        const cancelErr = yield* Effect.flip(
          configureInteractiveProfile('abandoned', cancelInteraction.layer),
        );
        expect(cancelErr.reason).toBe('auth_failed');
        const abandonedProfile = yield* Effect.gen(function* () {
          const profiles = yield* ProfileStore;
          return yield* profiles.getProfile('abandoned');
        }).pipe(Effect.provide(ProfileStoreLive.pipe(Layer.provide(PlatformServices))));
        expect(abandonedProfile).toBeUndefined();
      }),
  );

  it.live(
    'keeps interactive profile_oauth isolated from caller stack discovery and refuses to overwrite an existing broken Cloudflare connection',
    () =>
      Effect.gen(function* () {
        const oauthConsole = OperatorConsole.makeTest({
          interactive: true,
          selectAnswers: ['profile_oauth'],
        });
        const headlessErr = yield* Effect.flip(
          Effect.gen(function* () {
            const auth = yield* CloudflareAuth;
            return yield* auth.resolveTarget({ interactive: true });
          }).pipe(
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnv({ env: {} }),
            ),
            Effect.provide(CloudflareAuth.layerLive.pipe(Layer.provide(oauthConsole.layer))),
          ),
        );
        expect(headlessErr.reason).toBe('auth_failed');
        expect(headlessErr.message).not.toContain('Could not load auth providers');
        expect(headlessErr.message).not.toContain('alchemy.run.ts');

        yield* Effect.gen(function* () {
          const profiles = yield* ProfileStore;
          yield* profiles.createProfile('broken');
          yield* profiles.setProviderConfig('broken', 'Cloudflare', {
            method: 'stored',
            credentialType: 'apiToken',
            apiToken: 'existing-broken-token',
            accountId: 'not-a-valid-account',
          });
        }).pipe(Effect.provide(ProfileStoreLive.pipe(Layer.provide(PlatformServices))));

        const brokenConsole = OperatorConsole.makeTest({
          interactive: true,
          selectAnswers: ['profile_oauth'],
        });
        const brokenErr = yield* Effect.flip(
          Effect.gen(function* () {
            const auth = yield* CloudflareAuth;
            return yield* auth.resolveTarget({ profile: 'broken', interactive: true });
          }).pipe(
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnv({ env: {} }),
            ),
            Effect.provide(CloudflareAuth.layerLive.pipe(Layer.provide(brokenConsole.layer))),
          ),
        );
        expect(brokenErr.reason).toBe('auth_failed');
        expect(brokenErr.message).toContain('already has a Cloudflare connection configured');

        const brokenStored = yield* Effect.gen(function* () {
          const profiles = yield* ProfileStore;
          return yield* profiles.getProfile('broken');
        }).pipe(Effect.provide(ProfileStoreLive.pipe(Layer.provide(PlatformServices))));
        expect(brokenStored?.providers.Cloudflare).toEqual({
          method: 'stored',
          credentialType: 'apiToken',
          apiToken: 'existing-broken-token',
          accountId: 'not-a-valid-account',
        });
      }),
  );
});
