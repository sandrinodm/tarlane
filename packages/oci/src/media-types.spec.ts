import { describe, expect, it } from 'vite-plus/test';

import { imageManifestMediaTypes, isManifestMediaType } from './media-types.ts';

describe('Docker media types', () => {
  it('recognizes Docker and OCI image manifest media types', () => {
    expect(imageManifestMediaTypes).toContain('application/vnd.oci.image.manifest.v1+json');
    expect(isManifestMediaType('application/vnd.docker.distribution.manifest.v2+json')).toBe(true);
    expect(isManifestMediaType('application/octet-stream')).toBe(false);
  });

  it('does not accept legacy Docker schema 1 manifests', () => {
    expect(isManifestMediaType('application/vnd.docker.distribution.manifest.v1+json')).toBe(false);
    expect(isManifestMediaType('application/vnd.docker.distribution.manifest.v1+prettyjws')).toBe(
      false,
    );
  });
});
