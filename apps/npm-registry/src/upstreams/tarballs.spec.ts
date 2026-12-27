import { describe, expect, it } from 'vitest';

import { versionFromTarballName } from './tarballs.ts';

describe('versionFromTarballName', () => {
  it.each([
    ['pkg', 'pkg-1.2.3.tgz', '1.2.3'],
    ['pkg', 'pkg-0.0.0-3f2a9c1.tgz', '0.0.0-3f2a9c1'],
    ['pkg', 'pkg-1.0.0-0a.tgz', '1.0.0-0a'],
    ['pkg', 'pkg-1.0.0-20261026abc.tgz', '1.0.0-20261026abc'],
    ['@scope/pkg', 'pkg-1.0.0-rc.1+build.5.tgz', '1.0.0-rc.1+build.5'],
    ['Pkg', 'pkg-2.0.0.tgz', '2.0.0'],
  ])('derives the version for %s from %s', (packageName, tarballName, expected) => {
    expect(versionFromTarballName(packageName, tarballName)).toBe(expected);
  });

  it.each([
    ['pkg', 'other-1.0.0.tgz'],
    ['pkg', 'pkg-1.0.0.tar.gz'],
    ['pkg', 'pkg-v1.0.0.tgz'],
    ['pkg', 'pkg-1.0.0-00.tgz'],
    ['pkg', 'pkg-99999999999999999999.0.0.tgz'],
  ])('returns null for %s from %s', (packageName, tarballName) => {
    expect(versionFromTarballName(packageName, tarballName)).toBeNull();
  });
});
