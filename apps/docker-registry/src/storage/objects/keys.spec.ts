import { parseDigest } from '@tarlane/oci';
import { describe, expect, it } from 'vitest';

import { dockerBlobKey, dockerManifestKey, dockerUploadKey } from './keys.ts';

describe('Docker R2 key helpers', () => {
  it('builds stable keys for blobs, uploads, and manifests', () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    expect(dockerBlobKey(digest, 'commit-1')).toBe(
      `docker/blobs/sha256/aa/${'a'.repeat(64)}/commit-1`,
    );
    expect(dockerUploadKey('upload-1')).toBe('docker/uploads/upload-1/data');
    expect(dockerManifestKey('team/api', digest)).toBe(`docker/manifests/team/api/${digest}.json`);
  });

  it('builds the same blob key from a parsed digest and from its text', () => {
    const digest = `sha512:${'b'.repeat(128)}`;
    const parsed = parseDigest(digest);
    expect(parsed).not.toBeNull();
    expect(dockerBlobKey(parsed!, 'x')).toBe(`docker/blobs/sha512/bb/${'b'.repeat(128)}/x`);
    expect(dockerBlobKey(digest, 'x')).toBe(dockerBlobKey(parsed!, 'x'));
  });

  it('builds fixed-depth upload keys so colliding repository names cannot overlap chunk prefixes', () => {
    const first = dockerUploadKey('upload-1');
    const second = dockerUploadKey('upload-2');
    expect(first).toBe('docker/uploads/upload-1/data');
    expect(second.startsWith(`${first}.chunks/`)).toBe(false);
  });

  it('does not throw for text that is not a canonical digest and keeps it out of the digest prefixes', () => {
    for (const digest of [
      '',
      'sha256:abc',
      `sha1:${'a'.repeat(40)}`,
      `sha256:${'A'.repeat(64)}`,
      '../../x',
    ]) {
      const key = dockerBlobKey(digest, 'x');
      expect(key).toBe('docker/blobs/invalid/x');
    }
  });
});
