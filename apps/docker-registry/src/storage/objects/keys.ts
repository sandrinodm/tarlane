import type { ParsedDigest } from '@tarlane/oci';

import { parseDigest } from '@tarlane/oci';

/**
 * Builds the R2 key for one committed copy of Docker blob bytes.
 *
 * Each commit writes its own object so a failed digest check can never overwrite or delete bytes
 * that an existing blob row references.
 *
 * Code that has already parsed the digest passes the parsed value, which makes the key total. A
 * plain string is parsed here for callers that hold only the text; one that is not a canonical
 * digest lands under `docker/blobs/invalid/`, outside every digest prefix, instead of throwing.
 */
export function dockerBlobKey(digest: ParsedDigest | string, objectId: string): string {
  const parsed = typeof digest === 'string' ? parseDigest(digest) : digest;
  if (parsed === null) {
    return `docker/blobs/invalid/${objectId}`;
  }

  return `docker/blobs/${parsed.algorithm}/${parsed.hex.slice(0, 2)}/${parsed.hex}/${objectId}`;
}

/**
 * Every key namespace the registry writes: blob copies, manifest generations and upload
 * session/chunk objects. The `Artifacts` bucket is shared with npm, so cleanup never deletes a key
 * outside these.
 */
export const DOCKER_OBJECT_NAMESPACES = [
  'docker/manifests/',
  'docker/blobs/',
  'docker/uploads/',
] as const;

/**
 * SQL condition (no bound values) that holds when `column` lies in one of
 * {@link DOCKER_OBJECT_NAMESPACES}. Each namespace ends in `/`, so the keys under it sort from the
 * namespace up to (not including) the same text ending in `0`, the character after `/`: a range,
 * not a LIKE pattern.
 */
export function dockerNamespaceSql(column: string): string {
  return `(${DOCKER_OBJECT_NAMESPACES.map(
    (namespace) => `(${column} >= '${namespace}' AND ${column} < '${namespace.slice(0, -1)}0')`,
  ).join(' OR ')})`;
}

/**
 * Builds the R2 key for temporary upload bytes.
 *
 * Uses a fixed-depth, UUID-only key so no caller-controlled repository name can overlap another
 * session's `.chunks/` prefix. Existing sessions remain compatible through their stored `r2_key`.
 */
export function dockerUploadKey(uuid: string): string {
  return `docker/uploads/${uuid}/data`;
}

/**
 * Builds the R2 key for manifest JSON bytes.
 *
 * Every manifest write gets its own `generation` id, so a write, a failed push and the cleanup of a
 * replaced or purged manifest can never touch an object another write backs. Without a generation
 * this is the key rows written before generations used, which are still read through their stored
 * `r2_key`.
 */
export function dockerManifestKey(repository: string, digest: string, generation?: string): string {
  return generation === undefined
    ? `docker/manifests/${repository}/${digest}.json`
    : `docker/manifests/${repository}/${digest}/${generation}.json`;
}
