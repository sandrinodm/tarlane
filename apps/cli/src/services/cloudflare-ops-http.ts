import type { Schema } from 'effect';
import type { HttpClient, HttpClientResponse } from 'effect/http';

import { DateTime, Duration, Effect } from 'effect';
import { FetchHttpClient, HttpClientRequest } from 'effect/http';

import type { ResolvedCloudflareTarget } from './auth.ts';

import { CliOperatorError, safeErrorMessage } from '../errors.ts';
import { decodeJsonWithSchema, encodeJsonCompact } from '../json.ts';
import {
  D1BookmarkResponseSchema,
  D1ExportResponseSchema,
  R2ObjectsResponseSchema,
  WorkerDeploymentsResponseSchema,
} from './cloudflare-ops-schemas.ts';
import { sha256Hex } from './release-verify.ts';

/**
 * Default Cloudflare API v4 base URL.
 */
const CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4';

/**
 * Maximum polling iterations when waiting for an asynchronous D1 export job.
 */
const MAX_D1_EXPORT_POLLS = 120;

/**
 * Delay between D1 export poll requests.
 */
const D1_EXPORT_POLL_INTERVAL = Duration.seconds(2);

/**
 * Request body sent to Cloudflare's asynchronous D1 export polling endpoint.
 */
interface D1ExportPollBody {
  /**
   * Required polling output format discriminator.
   */
  readonly output_format: 'polling';

  /**
   * Optional continuation bookmark returned by the previous poll.
   */
  current_bookmark?: string;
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
  etag?: string;

  /**
   * Last-modified timestamp when returned by Cloudflare.
   */
  lastModified?: string;
}

/**
 * One authenticated Cloudflare REST API request.
 */
interface CfRequest {
  /**
   * Target Cloudflare account and credentials.
   */
  readonly target: ResolvedCloudflareTarget;

  /**
   * HTTP method.
   */
  readonly method: 'GET' | 'POST';

  /**
   * Path below the API base URL.
   */
  readonly path: string;

  /**
   * Optional JSON request body.
   */
  readonly body?: unknown;

  /**
   * Operation name used in error messages.
   */
  readonly operation: string;
}

/**
 * Sends an authenticated Cloudflare REST API request. Transport errors, redirects and rejected
 * credentials fail; the caller handles every other status.
 */
const cfSend = Effect.fnUntraced(function* (client: HttpClient.HttpClient, params: CfRequest) {
  const headers = yield* params.target.getAuthHeaders;
  const url = `${CLOUDFLARE_API_BASE}${params.path}`;
  let request = params.method === 'GET' ? HttpClientRequest.get(url) : HttpClientRequest.post(url);
  for (const [key, value] of Object.entries(headers)) {
    request = HttpClientRequest.setHeader(request, key, value);
  }

  if (params.body !== undefined) {
    const serialized = yield* encodeJsonCompact(params.body);
    request = HttpClientRequest.bodyText(request, serialized, 'application/json');
  }

  const response = yield* client.execute(request).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'manual' }),
    Effect.mapError(
      (error) =>
        new CliOperatorError({
          reason: 'cloudflare_api_failed',
          message: `Cloudflare API request failed during ${params.operation}: ${safeErrorMessage(error, 'network error')}.`,
        }),
    ),
  );
  if (response.status >= 300 && response.status < 400) {
    return yield* new CliOperatorError({
      reason: 'cloudflare_api_failed',
      message: `Cloudflare API returned unexpected redirect (${response.status}) during ${params.operation}.`,
    });
  }

  if (response.status === 401 || response.status === 403) {
    return yield* new CliOperatorError({
      reason: 'auth_failed',
      message: `Cloudflare API rejected credentials (HTTP ${response.status}) during ${params.operation}.`,
      guidance: 'Verify Cloudflare profile or API token permissions for D1, R2, and Workers.',
    });
  }

  return response;
});

/**
 * Decodes the JSON body of a successful Cloudflare REST API response via Schema, failing on any
 * non-2xx status.
 */
const cfDecodeJson = Effect.fnUntraced(function* <S extends Schema.Decoder<unknown>>(
  response: HttpClientResponse.HttpClientResponse,
  params: { readonly schema: S; readonly operation: string },
) {
  const text = yield* response.text.pipe(
    Effect.mapError(
      () =>
        new CliOperatorError({
          reason: 'cloudflare_api_failed',
          message: `Failed to read Cloudflare API response during ${params.operation}.`,
        }),
    ),
  );
  if (response.status < 200 || response.status >= 300) {
    return yield* new CliOperatorError({
      reason: 'cloudflare_api_failed',
      message: `Cloudflare API returned HTTP ${response.status} during ${params.operation}.`,
    });
  }

  return yield* decodeJsonWithSchema({
    schema: params.schema,
    raw: text,
    reason: 'cloudflare_api_failed',
    errorMessage: `Cloudflare API returned an unexpected payload during ${params.operation}.`,
  });
});

/**
 * Executes an authenticated Cloudflare REST API request and decodes its JSON response via Schema.
 */
export const cfRequestJson = Effect.fnUntraced(function* <S extends Schema.Decoder<unknown>>(
  client: HttpClient.HttpClient,
  params: CfRequest & { readonly schema: S },
) {
  return yield* cfDecodeJson(yield* cfSend(client, params), params);
});

/**
 * Same as `cfRequestJson`, but returns `undefined` when Cloudflare confirms with HTTP 404 that the
 * resource doesn't exist. Every other failure still fails.
 */
export const cfRequestJsonIfExists = Effect.fnUntraced(function* <
  S extends Schema.Decoder<unknown>,
>(client: HttpClient.HttpClient, params: CfRequest & { readonly schema: S }) {
  const response = yield* cfSend(client, params);
  return response.status === 404 ? undefined : yield* cfDecodeJson(response, params);
});

/**
 * Checks whether a Cloudflare resource endpoint exists. Only HTTP 404 indicates absence; redirects,
 * auth failures, rate limits, and 5xx responses fail closed.
 */
export const cfCheckExists = Effect.fnUntraced(function* (
  client: HttpClient.HttpClient,
  target: ResolvedCloudflareTarget,
  path: string,
  operation: string,
) {
  const headers = yield* target.getAuthHeaders;
  let request = HttpClientRequest.get(`${CLOUDFLARE_API_BASE}${path}`);
  for (const [key, value] of Object.entries(headers)) {
    request = HttpClientRequest.setHeader(request, key, value);
  }

  const response = yield* client.execute(request).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'manual' }),
    Effect.mapError(
      (error) =>
        new CliOperatorError({
          reason: 'cloudflare_api_failed',
          message: `Cloudflare API check failed during ${operation}: ${safeErrorMessage(error, 'network error')}.`,
        }),
    ),
  );
  if (response.status >= 300 && response.status < 400) {
    return yield* new CliOperatorError({
      reason: 'cloudflare_api_failed',
      message: `Cloudflare API returned unexpected redirect (${response.status}) during ${operation}.`,
    });
  }

  if (response.status === 401 || response.status === 403) {
    return yield* new CliOperatorError({
      reason: 'auth_failed',
      message: `Cloudflare API denied access (HTTP ${response.status}) during ${operation}.`,
    });
  }

  if (response.status === 404) {
    return false;
  }

  if (response.status >= 200 && response.status < 300) {
    return true;
  }

  return yield* new CliOperatorError({
    reason: 'cloudflare_api_failed',
    message: `Cloudflare API returned HTTP ${response.status} during ${operation}.`,
  });
});

/**
 * Fetches the current D1 Time Travel bookmark via Cloudflare's REST API.
 */
export const cfCaptureD1Bookmark = Effect.fnUntraced(function* (
  client: HttpClient.HttpClient,
  target: ResolvedCloudflareTarget,
  databaseId: string,
) {
  const capturedAt = DateTime.formatIso(yield* DateTime.now);
  const decoded = yield* cfRequestJson(client, {
    target,
    method: 'GET',
    path: `/accounts/${encodeURIComponent(target.accountId)}/d1/database/${encodeURIComponent(databaseId)}/time_travel/bookmark`,
    schema: D1BookmarkResponseSchema,
    operation: 'D1 Time Travel bookmark capture',
  });
  if (!decoded.success || decoded.result === undefined) {
    return yield* new CliOperatorError({
      reason: 'backup_failed',
      message: `Cloudflare did not return a D1 Time Travel bookmark for database "${databaseId}".`,
    });
  }

  return { bookmark: decoded.result.bookmark, capturedAt };
});

/**
 * Polls Cloudflare's asynchronous D1 export endpoint until a signed download URL is available.
 */
const pollD1ExportDownload = Effect.fnUntraced(function* (
  client: HttpClient.HttpClient,
  target: ResolvedCloudflareTarget,
  databaseId: string,
) {
  let currentBookmark: string | undefined;

  for (let attempt = 0; attempt < MAX_D1_EXPORT_POLLS; attempt += 1) {
    const body: D1ExportPollBody = { output_format: 'polling' };
    if (currentBookmark !== undefined) {
      body.current_bookmark = currentBookmark;
    }

    const decoded = yield* cfRequestJson(client, {
      target,
      method: 'POST',
      path: `/accounts/${encodeURIComponent(target.accountId)}/d1/database/${encodeURIComponent(databaseId)}/export`,
      body,
      schema: D1ExportResponseSchema,
      operation: 'D1 SQL export',
    });
    const status = decoded.result?.status;
    if (status === 'complete' && decoded.result?.result) {
      return decoded.result.result;
    }

    if (status === 'error') {
      return yield* new CliOperatorError({
        reason: 'backup_failed',
        message: `Cloudflare D1 export failed: ${decoded.result?.error ?? 'unknown error'}.`,
      });
    }

    currentBookmark = decoded.result?.at_bookmark ?? currentBookmark;
    yield* Effect.sleep(D1_EXPORT_POLL_INTERVAL);
  }

  return yield* new CliOperatorError({
    reason: 'backup_failed',
    message: 'Cloudflare D1 SQL export timed out before completing.',
  });
});

/**
 * Polls Cloudflare's asynchronous D1 export endpoint and downloads the signed SQL dump.
 */
export const cfExportD1Sql = Effect.fnUntraced(function* (
  client: HttpClient.HttpClient,
  target: ResolvedCloudflareTarget,
  databaseId: string,
) {
  const downloadInfo = yield* pollD1ExportDownload(client, target, databaseId);
  const response = yield* client.execute(HttpClientRequest.get(downloadInfo.signed_url)).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'manual' }),
    Effect.mapError(
      (error) =>
        new CliOperatorError({
          reason: 'backup_failed',
          message: `Failed to download D1 SQL export: ${safeErrorMessage(error, 'network error')}.`,
        }),
    ),
  );
  if (response.status < 200 || response.status >= 300) {
    return yield* new CliOperatorError({
      reason: 'backup_failed',
      message: `Signed D1 SQL export download returned HTTP ${response.status}.`,
    });
  }

  const buffer = yield* response.arrayBuffer.pipe(
    Effect.mapError(
      () =>
        new CliOperatorError({
          reason: 'backup_failed',
          message: 'Failed to read downloaded D1 SQL export stream.',
        }),
    ),
  );
  const bytes = new Uint8Array(buffer);
  return { filename: downloadInfo.filename, bytes, sha256: sha256Hex(bytes) };
});

/**
 * Reads the latest active deployment version ID for one Worker script. Returns `undefined` when the
 * Worker doesn't exist, as in a stage whose deployment was interrupted.
 */
export const cfFetchActiveWorkerVersion = Effect.fnUntraced(function* (
  client: HttpClient.HttpClient,
  target: ResolvedCloudflareTarget,
  scriptName: string,
) {
  const decoded = yield* cfRequestJsonIfExists(client, {
    target,
    method: 'GET',
    path: `/accounts/${encodeURIComponent(target.accountId)}/workers/scripts/${encodeURIComponent(scriptName)}/deployments`,
    schema: WorkerDeploymentsResponseSchema,
    operation: `Worker active version lookup (${scriptName})`,
  });
  if (decoded === undefined) {
    return undefined;
  }

  const versions = decoded.result?.deployments[0]?.versions ?? [];
  if (!decoded.success || versions.length === 0) {
    return yield* new CliOperatorError({
      reason: 'backup_failed',
      message: `Could not determine active Worker version ID for "${scriptName}".`,
    });
  }

  if (
    versions.length > 1 ||
    (versions[0]?.percentage !== undefined && versions[0].percentage !== 100)
  ) {
    const summary = versions
      .map((entry) => `${entry.version_id} (${entry.percentage ?? '?'}%)`)
      .join(', ');
    return yield* new CliOperatorError({
      reason: 'backup_failed',
      message:
        `Worker "${scriptName}" has ambiguous split or partial active traffic (${summary}); ` +
        'refusing to record a single active version.',
      guidance:
        'Wait for or finish any gradual Worker deployment so 100% of traffic routes to a single version, then retry.',
    });
  }

  const versionId = versions[0]?.version_id;
  if (versionId === undefined || versionId.length === 0) {
    return yield* new CliOperatorError({
      reason: 'backup_failed',
      message: `Could not determine active Worker version ID for "${scriptName}".`,
    });
  }

  return versionId;
});

/**
 * Inventories objects in an R2 bucket across paginated Cloudflare REST responses. The result is
 * marked `truncated` whenever Cloudflare reported more objects than were listed.
 */
export const cfInventoryR2Bucket = Effect.fnUntraced(function* (
  client: HttpClient.HttpClient,
  target: ResolvedCloudflareTarget,
  bucketName: string,
  maxPages: number,
) {
  const objects: Array<R2InventoryObject> = [];
  let cursor: string | undefined;
  let truncated = false;
  let totalBytes = 0;

  for (let page = 0; page < maxPages; page += 1) {
    const query = cursor !== undefined ? `?cursor=${encodeURIComponent(cursor)}` : '';
    const decoded = yield* cfRequestJson(client, {
      target,
      method: 'GET',
      path: `/accounts/${encodeURIComponent(target.accountId)}/r2/buckets/${encodeURIComponent(bucketName)}/objects${query}`,
      schema: R2ObjectsResponseSchema,
      operation: `R2 bucket inventory (${bucketName})`,
    });
    if (!decoded.success) {
      return yield* new CliOperatorError({
        reason: 'backup_failed',
        message: `Cloudflare R2 inventory failed for bucket "${bucketName}".`,
      });
    }

    for (const item of decoded.result ?? []) {
      totalBytes += item.size;
      const entry: R2InventoryObject = { key: item.key, size: item.size };
      if (item.etag !== undefined) {
        entry.etag = item.etag;
      }

      if (item.last_modified !== undefined) {
        entry.lastModified = item.last_modified;
      }

      objects.push(entry);
    }

    const nextCursor = decoded.result_info?.cursor ?? undefined;
    truncated = decoded.result_info?.is_truncated === true;
    if (!truncated || nextCursor === undefined) {
      break;
    }

    cursor = nextCursor;
  }

  return { bucketName, objectCount: objects.length, totalBytes, truncated, objects };
});
