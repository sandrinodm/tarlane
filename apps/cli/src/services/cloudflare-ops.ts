import { Context, Effect, Layer } from 'effect';
import { HttpClient } from 'effect/http';

import type { CliOperatorError } from '../errors.ts';
import type { AppliedMigrationRecord } from '../schemas.ts';
import type { ResolvedCloudflareTarget } from './auth.ts';
import type { StorageContents } from './cloudflare-ops-contents.ts';

import { isCliOperatorError } from '../errors.ts';
import {
  cfFetchWorkerSettings,
  cfListAppliedMigrations,
  verifyOneWorkerBindings,
} from './cloudflare-ops-bindings.ts';
import { cfInspectStorageContents } from './cloudflare-ops-contents.ts';
import {
  cfCaptureD1Bookmark,
  cfCheckExists,
  cfExportD1Sql,
  cfFetchActiveWorkerVersion,
  cfInventoryR2Bucket,
} from './cloudflare-ops-http.ts';
import { sha256Hex } from './release-verify.ts';

/**
 * Maximum R2 object listing pages retrieved during an operator inventory. The bound keeps the
 * inventory a quick overview; larger buckets are reported as truncated.
 */
export const DEFAULT_MAX_R2_INVENTORY_PAGES = 20;

/**
 * Live storage and Worker binding verification result comparing Cloudflare API responses against
 * recorded state.
 */
export interface LiveStorageVerification {
  /**
   * Whether the recorded D1 database exists and matches every verified Worker's `DB` binding.
   */
  readonly databaseExists: boolean;

  /**
   * Whether the recorded R2 bucket exists and matches every verified Worker's `BUCKET` binding.
   */
  readonly bucketExists: boolean;

  /**
   * Missing or mismatched required binding or resource descriptions detected during verification.
   */
  readonly missingResources: ReadonlyArray<string>;

  /**
   * The entries of `missingResources` about Workers that don't exist at all.
   */
  readonly missingWorkers?: ReadonlyArray<string> | undefined;
}

/**
 * Captured D1 Time Travel bookmark metadata.
 */
export interface CapturedD1Bookmark {
  /**
   * Opaque D1 Time Travel bookmark string.
   */
  readonly bookmark: string;

  /**
   * ISO-8601 UTC timestamp when the bookmark was retrieved.
   */
  readonly capturedAt: string;
}

/**
 * Completed durable D1 SQL export payload.
 */
export interface ExportedD1Sql {
  /**
   * Suggested filename returned by Cloudflare.
   */
  readonly filename: string;

  /**
   * Raw UTF-8 SQL dump bytes.
   */
  readonly bytes: Uint8Array;

  /**
   * Lowercase hex SHA-256 digest of the SQL bytes.
   */
  readonly sha256: string;
}

/**
 * Active Worker version IDs for all three Tarlane Workers.
 */
export interface ActiveWorkerVersions {
  /**
   * Active npm registry Worker version ID, or `undefined` when the Worker doesn't exist.
   */
  readonly npm: string | undefined;

  /**
   * Active Docker registry Worker version ID, or `undefined` when the Worker doesn't exist.
   */
  readonly docker: string | undefined;

  /**
   * Active dashboard Worker version ID, or `undefined` when the Worker doesn't exist.
   */
  readonly web: string | undefined;
}

/**
 * One R2 object entry recorded in a bucket inventory.
 */
interface R2InventoryObject {
  /**
   * Object key inside the bucket.
   */
  readonly key: string;

  /**
   * Object size in bytes.
   */
  readonly size: number;

  /**
   * Object ETag when returned by Cloudflare.
   */
  readonly etag?: string | undefined;

  /**
   * Last-modified timestamp when returned by Cloudflare.
   */
  readonly lastModified?: string | undefined;
}

/**
 * Result of inventorying an R2 artifacts bucket.
 */
export interface R2BucketInventoryResult {
  /**
   * R2 bucket name.
   */
  readonly bucketName: string;

  /**
   * Total objects enumerated.
   */
  readonly objectCount: number;

  /**
   * Sum of sizes in bytes across enumerated objects.
   */
  readonly totalBytes: number;

  /**
   * Whether pagination stopped before reaching the end of the bucket.
   */
  readonly truncated: boolean;

  /**
   * Enumerated object metadata entries.
   */
  readonly objects: ReadonlyArray<R2InventoryObject>;
}

/**
 * Parameters for verifying live D1, R2, and Worker bindings on Cloudflare.
 */
interface VerifyLiveStorageParams {
  /**
   * Target Cloudflare account and credentials.
   */
  readonly target: ResolvedCloudflareTarget;

  /**
   * Expected D1 database UUID.
   */
  readonly databaseId: string;

  /**
   * Expected R2 bucket name.
   */
  readonly bucketName: string;

  /**
   * Optional expected Analytics Engine dataset name bound as `DOWNLOADS` on the npm Worker.
   */
  readonly downloadsDataset?: string | undefined;

  /**
   * Worker script names whose live `/settings` bindings must match `DB`, `BUCKET`, and required
   * runtime bindings.
   */
  readonly workerNames?:
    | {
        readonly npm: string;
        readonly docker: string;
        readonly web: string;
      }
    | undefined;

  /**
   * Optional operator-supplied secret names expected to be bound on the corresponding Workers.
   */
  readonly requiredSecrets?: ReadonlyArray<string> | undefined;

  /**
   * Whether the stage records the account ID that download count queries need. Without it, the
   * dashboard Worker isn't given `ANALYTICS_API_TOKEN`. Defaults to `true`.
   */
  readonly analyticsAccountConfigured?: boolean | undefined;
}

/**
 * Shape of the `CloudflareOps` service.
 */
export interface CloudflareOpsShape {
  /**
   * Verifies that the recorded D1 database, R2 bucket, and live Worker settings bindings match the
   * recorded deployment state in the target Cloudflare account.
   */
  readonly verifyLiveStorage: (
    params: VerifyLiveStorageParams,
  ) => Effect.Effect<LiveStorageVerification, CliOperatorError>;

  /**
   * Reads applied SQL migration rows (`name`, `hash`) from live D1 `__alchemy_migrations`.
   */
  readonly listAppliedMigrations: (params: {
    readonly target: ResolvedCloudflareTarget;
    readonly databaseId: string;
  }) => Effect.Effect<ReadonlyArray<AppliedMigrationRecord>, CliOperatorError>;

  /**
   * Captures the current D1 Time Travel bookmark for `databaseId`.
   */
  readonly captureD1Bookmark: (params: {
    readonly target: ResolvedCloudflareTarget;
    readonly databaseId: string;
  }) => Effect.Effect<CapturedD1Bookmark, CliOperatorError>;

  /**
   * Exports a durable SQL dump from Cloudflare D1 and downloads its bytes.
   */
  readonly exportD1Sql: (params: {
    readonly target: ResolvedCloudflareTarget;
    readonly databaseId: string;
  }) => Effect.Effect<ExportedD1Sql, CliOperatorError>;

  /**
   * Reads the currently active deployment version IDs for all three Tarlane Workers.
   */
  readonly getWorkerActiveVersions: (params: {
    readonly target: ResolvedCloudflareTarget;
    readonly workerNames: {
      readonly npm: string;
      readonly docker: string;
      readonly web: string;
    };
  }) => Effect.Effect<ActiveWorkerVersions, CliOperatorError>;

  /**
   * Inventories objects in the R2 artifacts bucket (read-only).
   */
  readonly inventoryR2Bucket: (params: {
    readonly target: ResolvedCloudflareTarget;
    readonly bucketName: string;
    readonly maxPages?: number | undefined;
  }) => Effect.Effect<R2BucketInventoryResult, CliOperatorError>;

  /**
   * Looks for operator data in the storage of a stage (read-only). A missing resource holds none.
   */
  readonly inspectStorageContents: (params: {
    readonly target: ResolvedCloudflareTarget;
    readonly databaseIds: ReadonlyArray<string>;
    readonly bucketNames: ReadonlyArray<string>;
  }) => Effect.Effect<StorageContents, CliOperatorError>;
}

/**
 * Recording test controller for `CloudflareOps`.
 */
export interface TestCloudflareOpsController {
  /**
   * Ordered list of recorded operational calls.
   */
  readonly calls: Array<string>;

  /**
   * Test layer implementing `CloudflareOps`.
   */
  readonly layer: Layer.Layer<CloudflareOps>;
}

/**
 * Resolves a test fixture outcome that may be an explicit value, error, or lazy default.
 */
function resolveTestOutcome<A>(
  override: A | CliOperatorError | undefined,
  fallback: () => A,
): Effect.Effect<A, CliOperatorError> {
  if (override === undefined) {
    return Effect.succeed(fallback());
  }

  return isCliOperatorError(override) ? Effect.fail(override) : Effect.succeed(override);
}

/**
 * Verifies D1, R2, and (when provided) live Worker `/settings` bindings over an `HttpClient`.
 */
const verifyLiveStorage = Effect.fn('CloudflareOps.verifyLiveStorage')(function* (
  client: HttpClient.HttpClient,
  params: VerifyLiveStorageParams,
): Effect.fn.Return<LiveStorageVerification, CliOperatorError> {
  const { target, databaseId, bucketName, downloadsDataset, workerNames, requiredSecrets } = params;
  const analyticsAccountConfigured = params.analyticsAccountConfigured ?? true;
  const [databaseExists, bucketExists] = yield* Effect.all(
    [
      cfCheckExists(
        client,
        target,
        `/accounts/${encodeURIComponent(target.accountId)}/d1/database/${encodeURIComponent(databaseId)}`,
        'D1 verification',
      ),
      cfCheckExists(
        client,
        target,
        `/accounts/${encodeURIComponent(target.accountId)}/r2/buckets/${encodeURIComponent(bucketName)}`,
        'R2 verification',
      ),
    ],
    { concurrency: 2 },
  );
  const missingResources: Array<string> = [];
  const missingWorkers: Array<string> = [];
  if (!databaseExists) {
    missingResources.push(`D1:${databaseId}`);
  }

  if (!bucketExists) {
    missingResources.push(`R2:${bucketName}`);
  }

  let workersDbOk = true;
  let workersBucketOk = true;
  if (workerNames !== undefined) {
    const [npmBindings, dockerBindings, webBindings] = yield* Effect.all(
      [
        cfFetchWorkerSettings(client, target, workerNames.npm),
        cfFetchWorkerSettings(client, target, workerNames.docker),
        cfFetchWorkerSettings(client, target, workerNames.web),
      ],
      { concurrency: 3 },
    );
    const checks = [
      verifyOneWorkerBindings({
        role: 'npm',
        scriptName: workerNames.npm,
        bindings: npmBindings,
        databaseId,
        bucketName,
        downloadsDataset,
        requiredSecrets,
        analyticsAccountConfigured,
      }),
      verifyOneWorkerBindings({
        role: 'docker',
        scriptName: workerNames.docker,
        bindings: dockerBindings,
        databaseId,
        bucketName,
        requiredSecrets,
        analyticsAccountConfigured,
      }),
      verifyOneWorkerBindings({
        role: 'web',
        scriptName: workerNames.web,
        bindings: webBindings,
        databaseId,
        bucketName,
        requiredSecrets,
        analyticsAccountConfigured,
      }),
    ];
    for (const check of checks) {
      if (!check.dbMatch) {
        workersDbOk = false;
      }

      if (!check.bucketMatch) {
        workersBucketOk = false;
      }

      missingResources.push(...check.issues);
      if (!check.workerExists) {
        missingWorkers.push(...check.issues);
      }
    }
  }

  return {
    databaseExists: databaseExists && workersDbOk,
    bucketExists: bucketExists && workersBucketOk,
    missingResources,
    missingWorkers,
  };
});

/**
 * Cloudflare operational and recovery API service (D1 verification, Worker settings verification,
 * live D1 migration inspection, Time Travel bookmarks, D1 SQL exports, active Worker versions, and
 * R2 inventory).
 */
export class CloudflareOps extends Context.Service<CloudflareOps, CloudflareOpsShape>()(
  '@tarlane/cli/CloudflareOps',
) {
  /**
   * Live implementation over an Effect `HttpClient` with trace propagation disabled.
   */
  static readonly layerLive = Layer.effect(
    CloudflareOps,
    Effect.gen(function* () {
      const baseClient = yield* HttpClient.HttpClient;
      const client = HttpClient.transform(baseClient, (effect) =>
        effect.pipe(
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        ),
      );
      return {
        verifyLiveStorage: (params) => verifyLiveStorage(client, params),
        listAppliedMigrations: ({ target, databaseId }) =>
          cfListAppliedMigrations(client, target, databaseId),
        captureD1Bookmark: ({ target, databaseId }) =>
          cfCaptureD1Bookmark(client, target, databaseId),
        exportD1Sql: ({ target, databaseId }) => cfExportD1Sql(client, target, databaseId),
        getWorkerActiveVersions: Effect.fn('CloudflareOps.getWorkerActiveVersions')(function* ({
          target,
          workerNames,
        }) {
          const [npm, docker, web] = yield* Effect.all(
            [
              cfFetchActiveWorkerVersion(client, target, workerNames.npm),
              cfFetchActiveWorkerVersion(client, target, workerNames.docker),
              cfFetchActiveWorkerVersion(client, target, workerNames.web),
            ],
            { concurrency: 3 },
          );
          return { npm, docker, web };
        }),
        inventoryR2Bucket: ({ target, bucketName, maxPages = DEFAULT_MAX_R2_INVENTORY_PAGES }) =>
          cfInventoryR2Bucket(client, target, bucketName, maxPages),
        inspectStorageContents: (params) => cfInspectStorageContents(client, params),
      };
    }),
  );

  /**
   * Deterministic test double for Cloudflare operational/recovery calls.
   */
  static makeTest(options?: {
    readonly verifyLiveStorage?: LiveStorageVerification | CliOperatorError | undefined;
    readonly appliedMigrations?:
      | ReadonlyArray<AppliedMigrationRecord>
      | ((databaseId: string) => ReadonlyArray<AppliedMigrationRecord>)
      | CliOperatorError
      | undefined;
    readonly bookmark?: CapturedD1Bookmark | CliOperatorError | undefined;
    readonly exportSql?: ExportedD1Sql | CliOperatorError | undefined;
    readonly workerVersions?: ActiveWorkerVersions | CliOperatorError | undefined;
    readonly r2Inventory?: R2BucketInventoryResult | CliOperatorError | undefined;
    readonly storageContents?: StorageContents | CliOperatorError | undefined;
  }): TestCloudflareOpsController {
    const calls: Array<string> = [];
    const layer = Layer.succeed(CloudflareOps, {
      verifyLiveStorage: ({ databaseId, bucketName, workerNames }) =>
        Effect.suspend(() => {
          const suffix =
            workerNames !== undefined
              ? `:${workerNames.npm},${workerNames.docker},${workerNames.web}`
              : '';
          calls.push(`verifyLiveStorage:${databaseId}:${bucketName}${suffix}`);
          return resolveTestOutcome(options?.verifyLiveStorage, () => ({
            databaseExists: true,
            bucketExists: true,
            missingResources: [],
          }));
        }),
      listAppliedMigrations: ({ databaseId }) =>
        Effect.suspend(() => {
          calls.push(`listAppliedMigrations:${databaseId}`);
          const override = options?.appliedMigrations;
          if (typeof override === 'function') {
            return Effect.succeed(override(databaseId));
          }

          return resolveTestOutcome(override, () => []);
        }),
      captureD1Bookmark: ({ databaseId }) =>
        Effect.suspend(() => {
          calls.push(`captureD1Bookmark:${databaseId}`);
          return resolveTestOutcome(options?.bookmark, () => ({
            bookmark: '00000001-00000000-00004e20-abcdef0123456789',
            capturedAt: '2026-12-27T07:00:00.000Z',
          }));
        }),
      exportD1Sql: ({ databaseId }) =>
        Effect.suspend(() => {
          calls.push(`exportD1Sql:${databaseId}`);
          return resolveTestOutcome(options?.exportSql, () => {
            const bytes = new TextEncoder().encode('-- Tarlane D1 export fixture\nSELECT 1;\n');
            return { filename: `${databaseId}.sql`, bytes, sha256: sha256Hex(bytes) };
          });
        }),
      getWorkerActiveVersions: ({ workerNames }) =>
        Effect.suspend(() => {
          calls.push(
            `getWorkerActiveVersions:${workerNames.npm},${workerNames.docker},${workerNames.web}`,
          );
          return resolveTestOutcome(options?.workerVersions, () => ({
            npm: 'ver-npm-0001',
            docker: 'ver-docker-0001',
            web: 'ver-web-0001',
          }));
        }),
      inventoryR2Bucket: ({ bucketName }) =>
        Effect.suspend(() => {
          calls.push(`inventoryR2Bucket:${bucketName}`);
          return resolveTestOutcome(options?.r2Inventory, () => ({
            bucketName,
            objectCount: 2,
            totalBytes: 4096,
            truncated: false,
            objects: [
              { key: 'npm/pkg-1.0.0.tgz', size: 1024 },
              { key: 'blobs/sha256/deadbeef', size: 3072 },
            ],
          }));
        }),
      inspectStorageContents: ({ databaseIds, bucketNames }) =>
        Effect.suspend(() => {
          calls.push(`inspectStorageContents:${databaseIds.join(',')}:${bucketNames.join(',')}`);
          return resolveTestOutcome(options?.storageContents, () => ({
            databaseRows: [],
            nonEmptyBuckets: [],
          }));
        }),
    });

    return { calls, layer };
  }
}
