/**
 * Docker and OCI manifest media types accepted by the registry.
 */
export const imageManifestMediaTypes = [
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.artifact.manifest.v1+json',
] as const;

/**
 * Checks whether a value is an accepted manifest or index media type.
 */
export function isManifestMediaType(
  value: string,
): value is (typeof imageManifestMediaTypes)[number] {
  return imageManifestMediaTypes.some((mediaType) => mediaType === value);
}
