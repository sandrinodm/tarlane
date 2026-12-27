import { parseDigest } from '@tarlane/oci';
import { parseRepositoryName } from '@tarlane/oci';

/**
 * Parsed Docker blob route parameters.
 */
export type BlobRouteMatch = {
  /**
   * Repository name from the path, such as `team/api`.
   */
  repository: string;

  /**
   * Digest from the path, in `algorithm:hex` form.
   */
  digest: string;
};

/**
 * Parsed Docker upload route parameters.
 */
export type UploadRouteMatch = {
  /**
   * Repository name from the path.
   */
  repository: string;

  /**
   * Upload session id from the path, or null for the upload-start route.
   */
  uploadId: string | null;
};

/**
 * Parsed Docker manifest route parameters.
 */
export type ManifestRouteMatch = {
  /**
   * Repository name from the path.
   */
  repository: string;

  /**
   * Tag or digest from the path.
   */
  reference: string;
};

/**
 * Parsed Docker tag list route parameters.
 */
export type TagsRouteMatch = {
  /**
   * Repository name from the path.
   */
  repository: string;
};

/**
 * Parsed Docker referrers route parameters.
 */
export type ReferrersRouteMatch = {
  /**
   * Repository name from the path.
   */
  repository: string;

  /**
   * Parsed digest, or null when the final path segment is not a valid digest.
   */
  digest: string | null;
};

/**
 * Matches `/v2/<name>/blobs/<digest>`.
 */
export function matchBlobPath(path: string): BlobRouteMatch | null {
  const parts = path.split('/').filter(Boolean);
  const markerIndex = parts.length - 2;
  if (parts[0] !== 'v2' || markerIndex < 2 || parts[markerIndex] !== 'blobs') {
    return null;
  }

  const repository = parseRepositoryName(parts.slice(1, markerIndex).join('/'));
  const digest = parseDigest(parts.at(-1) ?? '');
  return repository !== null && digest !== null ? { repository, digest: digest.value } : null;
}

/**
 * Segments an upload path may hold after `blobs`: `uploads` and an optional upload id.
 */
const MAX_UPLOAD_SEGMENTS_AFTER_BLOBS = 2;

/**
 * Matches `/v2/<name>/blobs/uploads/` and `/v2/<name>/blobs/uploads/<uuid>`.
 */
export function matchUploadPath(path: string): UploadRouteMatch | null {
  const parts = path.split('/').filter(Boolean);
  const blobsIndex = parts.lastIndexOf('blobs');
  if (parts[0] !== 'v2' || blobsIndex < 2 || parts[blobsIndex + 1] !== 'uploads') {
    return null;
  }

  const repository = parseRepositoryName(parts.slice(1, blobsIndex).join('/'));
  if (repository === null) {
    return null;
  }

  const uploadId = parts.length > blobsIndex + 2 ? (parts[blobsIndex + 2] ?? null) : null;
  const segmentsAfterBlobs = parts.length - blobsIndex - 1;
  if (segmentsAfterBlobs > MAX_UPLOAD_SEGMENTS_AFTER_BLOBS) {
    return null;
  }

  return { repository, uploadId };
}

/**
 * Matches `/v2/<name>/manifests/<reference>`.
 */
export function matchManifestPath(path: string): ManifestRouteMatch | null {
  const parts = path.split('/').filter(Boolean);
  const markerIndex = parts.length - 2;
  if (parts[0] !== 'v2' || markerIndex < 2 || parts[markerIndex] !== 'manifests') {
    return null;
  }

  const repository = parseRepositoryName(parts.slice(1, markerIndex).join('/'));
  const reference = parts.at(-1);
  return repository !== null && reference !== undefined ? { repository, reference } : null;
}

/**
 * Matches `/v2/<name>/tags/list`.
 */
export function matchTagsPath(path: string): TagsRouteMatch | null {
  const parts = path.split('/').filter(Boolean);
  const markerIndex = parts.length - 2;
  const isTagsListPath =
    parts[0] === 'v2' &&
    markerIndex >= 2 &&
    parts[markerIndex] === 'tags' &&
    parts.at(-1) === 'list';
  if (!isTagsListPath) {
    return null;
  }

  const repository = parseRepositoryName(parts.slice(1, markerIndex).join('/'));
  return repository !== null ? { repository } : null;
}

/**
 * Matches `/v2/<name>/referrers/<digest>`. Any final segment matches so the handler can answer a
 * malformed digest with 400 instead of a missing route.
 */
export function matchReferrersPath(path: string): ReferrersRouteMatch | null {
  const parts = path.split('/').filter(Boolean);
  const markerIndex = parts.length - 2;
  if (parts[0] !== 'v2' || markerIndex < 2 || parts[markerIndex] !== 'referrers') {
    return null;
  }

  const repository = parseRepositoryName(parts.slice(1, markerIndex).join('/'));
  if (repository === null) {
    return null;
  }

  const digest = parseDigest(parts.at(-1) ?? '');
  return { repository, digest: digest === null ? null : digest.value };
}
