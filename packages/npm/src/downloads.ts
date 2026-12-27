/**
 * Inclusive UTC day range, as `YYYY-MM-DD` strings.
 */
export type DownloadPeriod = {
  /**
   * First day included.
   */
  start: string;

  /**
   * Last day included.
   */
  end: string;
};

/**
 * Downloads for one day.
 */
export type DailyDownloads = {
  /**
   * UTC day, `YYYY-MM-DD`.
   */
  day: string;

  /**
   * Downloads counted that day.
   */
  downloads: number;
};

/**
 * Milliseconds in one day.
 */
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Length of a `YYYY-MM-DD` day, which is also the date prefix of an ISO timestamp.
 */
const ISO_DAY_LENGTH = 10;

/**
 * Longest range accepted, matching npm's 18-month limit.
 */
const MAX_RANGE_DAYS = 549;

/**
 * Maximum 4-digit UTC year accepted for ISO `YYYY-MM-DD` date strings.
 */
const MAX_ISO_YEAR = 9999;

/**
 * Matches a `YYYY-MM-DD` day string.
 */
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Day counts of the named periods. A `Map` keeps inherited properties such as `constructor` from
 * matching.
 */
const NAMED_PERIOD_DAYS: ReadonlyMap<string, number> = new Map([
  ['last-day', 1],
  ['last-week', 7],
  ['last-month', 30],
  ['last-year', 365],
]);

/**
 * Parses npm's download period syntax.
 *
 * Accepts `last-day`, `last-week`, `last-month`, `last-year`, a single day `YYYY-MM-DD`, or
 * `YYYY-MM-DD:YYYY-MM-DD`. Named periods end yesterday, the last complete day, as npm's API does.
 * Returns null for anything else.
 */
export function parseDownloadPeriod(value: string, now: Date): DownloadPeriod | null {
  const yesterday = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - DAY_MS,
  );
  const days = NAMED_PERIOD_DAYS.get(value);
  if (days !== undefined) {
    return { start: isoDay(addDays(yesterday, 1 - days)), end: isoDay(yesterday) };
  }

  const parts = value.split(':');
  if (parts.length > 2) {
    return null;
  }

  const [first, second = first] = parts;
  const start = parseDay(first ?? '');
  const end = parseDay(second ?? '');
  if (start === null || end === null || end < start) {
    return null;
  }

  if ((end.getTime() - start.getTime()) / DAY_MS >= MAX_RANGE_DAYS) {
    return null;
  }

  return { start: isoDay(start), end: isoDay(end) };
}

/**
 * Allow-list for package names interpolated into Analytics Engine SQL.
 *
 * Covers every valid npm name (lowercase letters, digits, `@`, `/`, `.`, `_`, `~`, `-`); quotes,
 * backslashes, whitespace and comment markers never match.
 */
const PACKAGE_NAME_SQL_PATTERN = /^[a-z0-9@/._~-]+$/u;

/**
 * Longest package name accepted in a download query, matching the npm name limit.
 */
const MAX_PACKAGE_NAME_LENGTH = 214;

/**
 * Matches every character that is not allowed in an Analytics Engine dataset name.
 */
const NON_DATASET_CHARACTER_PATTERN = /[^A-Za-z0-9_]/g;

/**
 * Base of the Cloudflare accounts API; the account id and the SQL path follow it.
 */
const ACCOUNTS_API_URL = 'https://api.cloudflare.com/client/v4/accounts';

/**
 * Builds the Analytics Engine SQL that counts a package's daily downloads.
 *
 * The registry writes one data point per download with `index1` set to the package name and
 * `double1 = 1`; `_sample_interval` corrects for sampling. Throws a RangeError for any name outside
 * the npm name character allow-list, because the name is interpolated into the query text.
 */
export function dailyDownloadsSql(
  dataset: string,
  packageName: string,
  period: DownloadPeriod,
): string {
  if (packageName.length > MAX_PACKAGE_NAME_LENGTH || !PACKAGE_NAME_SQL_PATTERN.test(packageName)) {
    throw new RangeError(
      'Package name contains characters that are not allowed in download queries',
    );
  }

  const startDate = parseDay(period.start);
  const endDate = parseDay(period.end);
  if (startDate === null || endDate === null || endDate < startDate) {
    throw new RangeError('Download period must contain valid YYYY-MM-DD dates before 9999-12-31');
  }

  const endExclusive = isoDay(addDays(endDate, 1));
  return [
    `SELECT toStartOfInterval(timestamp, INTERVAL '1' DAY) AS day, SUM(_sample_interval * double1) AS downloads`,
    `FROM ${dataset.replaceAll(NON_DATASET_CHARACTER_PATTERN, '')}`,
    `WHERE index1 = '${packageName.replaceAll("'", "''")}'`,
    `AND timestamp >= toDateTime('${period.start} 00:00:00')`,
    `AND timestamp < toDateTime('${endExclusive} 00:00:00')`,
    'GROUP BY day ORDER BY day',
  ].join(' ');
}

/**
 * Analytics Engine SQL API endpoint for an account.
 */
export function analyticsEngineSqlUrl(accountId: string): string {
  return `${ACCOUNTS_API_URL}/${encodeURIComponent(accountId)}/analytics_engine/sql`;
}

/**
 * Turns Analytics Engine result rows into one entry per day of the period.
 *
 * Rows without a string `day` are skipped, `downloads` is coerced with `Number(...) || 0`, and days
 * with no row report zero. Counts are rounded because sampled sums can be fractional.
 */
export function zeroFillDailyDownloads(
  period: DownloadPeriod,
  rows: ReadonlyArray<{ day?: unknown; downloads?: unknown }>,
): Array<DailyDownloads> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (typeof row.day === 'string') {
      counts.set(row.day.slice(0, ISO_DAY_LENGTH), Number(row.downloads) || 0);
    }
  }

  if (!DAY_PATTERN.test(period.start) || !DAY_PATTERN.test(period.end)) {
    return [];
  }

  const startMs = Date.parse(`${period.start}T00:00:00Z`);
  const endMs = Date.parse(`${period.end}T00:00:00Z`);
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) {
    return [];
  }

  const days: Array<DailyDownloads> = [];
  for (
    let ms = startMs, count = 0;
    ms <= endMs && count < MAX_RANGE_DAYS;
    ms += DAY_MS, count += 1
  ) {
    const day = isoDay(new Date(ms));
    days.push({ day, downloads: Math.round(counts.get(day) ?? 0) });
  }

  return days;
}

/**
 * Parses a `YYYY-MM-DD` day as UTC midnight.
 */
function parseDay(value: string): Date | null {
  if (!DAY_PATTERN.test(value)) {
    return null;
  }

  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || isoDay(date) !== value) {
    return null;
  }

  return addDays(date, 1).getUTCFullYear() > MAX_ISO_YEAR ? null : date;
}

/**
 * Adds whole days to a date.
 */
function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * DAY_MS);
}

/**
 * Formats a date as `YYYY-MM-DD` in UTC.
 */
function isoDay(date: Date): string {
  return date.toISOString().slice(0, ISO_DAY_LENGTH);
}
