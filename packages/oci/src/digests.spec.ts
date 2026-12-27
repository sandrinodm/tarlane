import { describe, expect, it } from 'vite-plus/test';

import { parseDigest } from './digests.ts';

const validSha256 = `sha256:${'a'.repeat(64)}`;

describe('parseDigest', () => {
  it('accepts canonical sha256 digests', () => {
    expect(parseDigest(validSha256)).toEqual({
      algorithm: 'sha256',
      hex: 'a'.repeat(64),
      value: validSha256,
    });
  });

  it('accepts canonical sha512 digests', () => {
    expect(parseDigest(`sha512:${'a'.repeat(128)}`)).toMatchObject({
      algorithm: 'sha512',
      hex: 'a'.repeat(128),
    });
  });

  it('rejects unknown algorithms, uppercase, wrong-length, and non-hex digests', () => {
    expect(parseDigest(`sha384:${'a'.repeat(96)}`)).toBeNull();
    expect(parseDigest(`sha512:${'a'.repeat(64)}`)).toBeNull();
    expect(parseDigest(`sha256:${'A'.repeat(64)}`)).toBeNull();
    expect(parseDigest(`sha256:${'a'.repeat(63)}`)).toBeNull();
    expect(parseDigest(`sha256:${'g'.repeat(64)}`)).toBeNull();
  });
});
