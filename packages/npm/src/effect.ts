import { Effect, Redacted, Schema } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';

import type { DailyDownloads, DownloadPeriod } from './downloads.ts';
import type { TarballInspectionLimits } from './tarball/inspect.ts';
import type { TarEntryReadOptions, TarStreamOptions } from './tarball/stream.ts';

import { analyticsEngineSqlUrl, dailyDownloadsSql, zeroFillDailyDownloads } from './downloads.ts';
import { TarballCorrupt, TarballTooLarge, TarballTooManyEntries } from './tarball/errors.ts';
import { inspectGzipTarball } from './tarball/inspect.ts';
import { assertDecompressionLimit } from './tarball/reader.ts';
import { listGzipTarEntriesFromStream, readGzipTarEntryFromStream } from './tarball/stream.ts';

/**
 * Recognizes the reader's own failure for an exceeded size budget.
 */
const isTooLarge = Schema.is(TarballTooLarge);

/**
 * Recognizes the reader's own failure for an exceeded entry limit.
 */
const isTooManyEntries = Schema.is(TarballTooManyEntries);

export { TarballCorrupt, TarballTooLarge, TarballTooManyEntries };

/**
 * Inspects a gzip stream within the expanded-size and README byte budgets. Invalid limits are
 * defects. Expansion overflow fails with {@link TarballTooLarge}, corrupt gzip with
 * {@link TarballCorrupt}. A strict inspection also fails with TarballCorrupt for an archive that tar
 * readers could unpack differently, and with {@link TarballTooManyEntries} past the entry limit.
 */
export const inspectTarball = Effect.fn('Tarball.inspectTarball')(function* (
  stream: ReadableStream<Uint8Array>,
  limits: TarballInspectionLimits,
) {
  yield* Effect.sync(() => {
    assertDecompressionLimit(limits.maxBytes);
    assertDecompressionLimit(limits.maxReadmeBytes);
    if (limits.maxEntries !== undefined) {
      assertDecompressionLimit(limits.maxEntries);
    }
  });

  return yield* Effect.tryPromise({
    try: (signal) => inspectGzipTarball(stream, limits, signal),
    catch: (error) => (isTooManyEntries(error) ? error : tarballError(error)),
  });
});

/**
 * Lists the regular files and directories in a gzipped tar stream without buffering the expanded
 * archive. Invalid limits are defects; corrupt gzip and expansion overflow fail with
 * {@link TarballCorrupt} and {@link TarballTooLarge}, respectively.
 */
export const listGzipTarEntries = Effect.fn('Tarball.listGzipTarEntries')(function* (
  stream: ReadableStream<Uint8Array>,
  options: Omit<TarStreamOptions, 'signal'> = {},
) {
  yield* Effect.sync(() => {
    if (options.maxBytes !== undefined) {
      assertDecompressionLimit(options.maxBytes);
    }

    if (options.maxEntries !== undefined) {
      assertDecompressionLimit(options.maxEntries);
    }
  });

  return yield* Effect.tryPromise({
    try: (signal) => listGzipTarEntriesFromStream(stream, { ...options, signal }),
    catch: tarballError,
  });
});

/**
 * Streams one regular file from a gzipped tar stream without buffering the expanded archive,
 * resolving duplicate paths last-wins. Invalid limits are defects; corrupt gzip and expansion
 * overflow fail with {@link TarballCorrupt} and {@link TarballTooLarge}, respectively.
 */
export const readGzipTarEntry = Effect.fn('Tarball.readGzipTarEntry')(function* (
  stream: ReadableStream<Uint8Array>,
  path: string,
  options: Omit<TarEntryReadOptions, 'signal'> = {},
) {
  yield* Effect.sync(() => {
    if (options.maxBytes !== undefined) {
      assertDecompressionLimit(options.maxBytes);
    }

    if (options.maxEntries !== undefined) {
      assertDecompressionLimit(options.maxEntries);
    }

    if (options.maxFileBytes !== undefined) {
      assertDecompressionLimit(options.maxFileBytes);
    }
  });

  return yield* Effect.tryPromise({
    try: (signal) => readGzipTarEntryFromStream(stream, path, { ...options, signal }),
    catch: tarballError,
  });
});

/**
 * Preserves the size budget on overflow and wraps other failures as a corrupt tarball.
 */
function tarballError(error: unknown): TarballTooLarge | TarballCorrupt {
  return isTooLarge(error) ? error : new TarballCorrupt({ cause: error });
}

/**
 * Why a download statistics query failed.
 */
export class DownloadsQueryError extends Schema.TaggedError<DownloadsQueryError>()(
  'DownloadsQueryError',
  {
    /**
     * `invalid_name`: the package name cannot go into the SQL; `transport`: the request failed;
     * `status`: non-2xx answer; `decode`: the body was not the expected JSON.
     */
    reason: Schema.Literals(['invalid_name', 'transport', 'status', 'decode']),

    /**
     * Underlying failure.
     */
    cause: Schema.Defect(),
  },
) {}

/**
 * Credentials and dataset for Analytics Engine SQL queries.
 */
export type DownloadsQueryConfig = {
  /**
   * Cloudflare account id.
   */
  accountId: string;

  /**
   * API token with Account Analytics read access.
   */
  apiToken: Redacted.Redacted;

  /**
   * Analytics Engine dataset written by the npm registry.
   */
  dataset: string;
};

/**
 * Lenient shape of the Analytics Engine answer. Row fields stay `unknown`: rows without a string
 * `day` are skipped and `downloads` is coerced later.
 */
const AnalyticsAnswer = Schema.Struct({
  /**
   * Optional array of daily aggregation rows returned by Analytics Engine.
   */
  data: Schema.optional(
    Schema.Array(
      Schema.Struct({
        /**
         * Day timestamp string returned by the SQL aggregation.
         */
        day: Schema.optional(Schema.Unknown),

        /**
         * Sampled download count value (string or number) for that day.
         */
        downloads: Schema.optional(Schema.Unknown),
      }),
    ),
  ),
});

/**
 * First status code of the 2xx success range.
 */
const FIRST_SUCCESS_STATUS = 200;

/**
 * First status code after the 2xx success range.
 */
const FIRST_STATUS_AFTER_SUCCESS = 300;

/**
 * Queries zero-filled daily download counts from the Analytics Engine SQL API.
 *
 * No timeout or logging happens here; the caller owns both. The request has its own scope, so an
 * answer whose body is never read does not keep the connection open.
 */
export const fetchDailyDownloads = Effect.fn('Downloads.fetchDailyDownloads')(function* (
  config: DownloadsQueryConfig,
  packageName: string,
  period: DownloadPeriod,
) {
  const sql = yield* Effect.try({
    try: () => dailyDownloadsSql(config.dataset, packageName, period),
    catch: (cause) => new DownloadsQueryError({ reason: 'invalid_name', cause }),
  });
  const client = HttpClient.withScope(yield* HttpClient.HttpClient);
  const response = yield* client
    .execute(
      HttpClientRequest.post(analyticsEngineSqlUrl(config.accountId)).pipe(
        HttpClientRequest.bearerToken(Redacted.value(config.apiToken)),
        HttpClientRequest.bodyText(sql, 'text/plain;charset=UTF-8'),
      ),
    )
    .pipe(
      // Trace headers are for our own services only.
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      // The bearer token must never follow a redirect. A 3xx falls through to the status check
      // below.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'manual' }),
      Effect.mapError((cause) => new DownloadsQueryError({ reason: 'transport', cause })),
    );
  if (response.status < FIRST_SUCCESS_STATUS || response.status >= FIRST_STATUS_AFTER_SUCCESS) {
    return yield* new DownloadsQueryError({
      reason: 'status',
      cause: new Error(`HTTP ${response.status}`),
    });
  }

  const answer = yield* HttpClientResponse.schemaBodyJson(AnalyticsAnswer)(response).pipe(
    Effect.mapError((cause) => new DownloadsQueryError({ reason: 'decode', cause })),
  );
  return zeroFillDailyDownloads(period, answer.data ?? []) satisfies ReadonlyArray<DailyDownloads>;
}, Effect.scoped);
