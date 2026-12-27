import type { DownloadPeriod } from '@tarlane/npm';

import { fetchDailyDownloads } from '@tarlane/npm/effect';
import { Cause, Duration, Effect, Option } from 'effect';

import { RegistryConfig } from '../runtime/config.ts';
import { RegistryError } from '../runtime/errors.ts';

export { type DownloadPeriod, parseDownloadPeriod } from '@tarlane/npm';

/**
 * Upper bound for one Analytics Engine SQL API call, including its body.
 */
const ANALYTICS_QUERY_TIMEOUT = Duration.seconds(10);

/**
 * Log event for every download statistics query that fails or times out.
 */
const QUERY_FAILED_EVENT = 'npm.downloads.query_failed';

/**
 * Reads daily download counts for a package from Analytics Engine.
 *
 * Fails with 501 when the account id or API token is not configured, and with 502 when the
 * Analytics Engine SQL API cannot answer.
 */
export const getDailyDownloads = Effect.fn('getDailyDownloads')(function* (
  packageName: string,
  period: DownloadPeriod,
) {
  const queryConfig = yield* analyticsQueryConfig();
  // The query rejects names outside npm's character allow-list.
  // Interruption on timeout aborts the in-flight request.
  const days = yield* fetchDailyDownloads(queryConfig, packageName, period).pipe(
    Effect.tapError((error) =>
      Effect.logWarning('download statistics query failed', Cause.fail(error)).pipe(
        Effect.annotateLogs({
          event: QUERY_FAILED_EVENT,
          packageName,
          reason: error.reason,
        }),
      ),
    ),
    Effect.catchTag('DownloadsQueryError', downloadsUnavailable),
    Effect.timeoutOrElse({
      duration: ANALYTICS_QUERY_TIMEOUT,
      orElse: () =>
        Effect.logWarning('download statistics query timed out').pipe(
          Effect.annotateLogs({ event: QUERY_FAILED_EVENT, packageName }),
          Effect.andThen(downloadsUnavailable),
        ),
    }),
  );
  return days;
});

/**
 * The Analytics Engine settings a query needs. Fails with 501 when the account id or API token is
 * missing.
 */
const analyticsQueryConfig = Effect.fnUntraced(function* () {
  const config = yield* RegistryConfig;
  if (Option.isNone(config.cloudflareAccountId) || Option.isNone(config.analyticsApiToken)) {
    return yield* RegistryError.create(
      501,
      'not_implemented',
      'download statistics are not configured',
      'E_DOWNLOADS_UNAVAILABLE',
    );
  }

  return {
    accountId: config.cloudflareAccountId.value,
    apiToken: config.analyticsApiToken.value,
    dataset: config.downloadsDataset,
  };
});

/**
 * The 502 answered whenever the query cannot produce counts.
 */
function downloadsUnavailable() {
  return RegistryError.create(
    502,
    'bad_gateway',
    'download statistics could not be loaded',
    'E_DOWNLOADS_UNAVAILABLE',
  );
}
