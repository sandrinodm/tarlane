import type { ValidatedPublish } from './types.ts';

/**
 * Builds the temporary R2 key used before package metadata activation.
 *
 * Staging keeps partially-uploaded tarballs out of the install path until D1 rows have been written
 * and the object has been copied into its final key.
 */
export function stageTarballKey(publish: ValidatedPublish, attemptId: string): string {
  return [
    '_staging',
    attemptId,
    encodeURIComponent(publish.packageName),
    publish.version,
    encodeURIComponent(publish.tarball.attachmentName),
  ].join('/');
}

/**
 * Builds the stable R2 key used by active package tarball metadata.
 *
 * The key includes package name and version so purge, audit, and recovery jobs can reason about
 * objects without consulting npm attachment filenames alone.
 */
export function finalTarballKey(publish: ValidatedPublish, attemptId: string): string {
  return [
    'packages',
    encodeURIComponent(publish.packageName),
    publish.version,
    attemptId,
    encodeURIComponent(publish.tarball.attachmentName),
  ].join('/');
}

/**
 * Builds the staging R2 key for an attachment other than the main tarball, such as provenance. It
 * follows the same layout as `stageTarballKey`.
 */
export function stageAttachmentKey(
  publish: ValidatedPublish,
  attachmentName: string,
  attemptId: string,
): string {
  return [
    '_staging',
    attemptId,
    encodeURIComponent(publish.packageName),
    publish.version,
    encodeURIComponent(attachmentName),
  ].join('/');
}

/**
 * Builds the stable R2 key for an attachment other than the main tarball, once the publish is
 * activated. It follows the same layout as `finalTarballKey`.
 */
export function finalAttachmentKey(
  publish: ValidatedPublish,
  attachmentName: string,
  attemptId: string,
): string {
  return [
    'packages',
    encodeURIComponent(publish.packageName),
    publish.version,
    attemptId,
    encodeURIComponent(attachmentName),
  ].join('/');
}

/**
 * Returns the README filename used for version-scoped R2 storage. Falls back to `README.md` when
 * the publisher omits the name or sends only whitespace.
 */
export function readmeFilename(filename: string | null): string {
  return filename?.trim() || 'README.md';
}

/**
 * Returns the content type stored with the README R2 object: markdown for `.md` files, plain text
 * for anything else.
 */
export function readmeContentType(filename: string): string {
  return filename.toLowerCase().endsWith('.md')
    ? 'text/markdown; charset=utf-8'
    : 'text/plain; charset=utf-8';
}

/**
 * Builds the stable R2 key used by version-scoped README metadata.
 */
export function finalReadmeKey(publish: ValidatedPublish, attemptId: string): string {
  return [
    'packages',
    encodeURIComponent(publish.packageName),
    publish.version,
    attemptId,
    'readme',
    encodeURIComponent(readmeFilename(publish.packageMetadata.readmeFilename)),
  ].join('/');
}
