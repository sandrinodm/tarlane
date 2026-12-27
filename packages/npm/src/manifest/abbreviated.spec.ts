import { describe, expect, it } from 'vite-plus/test';

import { abbreviatePackument, buildAbbreviatedManifest } from './abbreviated.ts';

describe('abbreviated npm metadata', () => {
  it('keeps install fields and derives hasInstallScript from lifecycle scripts', () => {
    expect(
      buildAbbreviatedManifest({
        name: 'pkg',
        version: '1.0.0',
        description: 'dropped',
        peerDependenciesMeta: { react: { optional: true } },
        bundledDependencies: ['inner'],
        scripts: { install: 'node-gyp rebuild' },
        dist: { tarball: 'https://example.test/pkg-1.0.0.tgz' },
      }),
    ).toEqual({
      name: 'pkg',
      version: '1.0.0',
      peerDependenciesMeta: { react: { optional: true } },
      bundleDependencies: ['inner'],
      hasInstallScript: true,
      dist: { tarball: 'https://example.test/pkg-1.0.0.tgz' },
    });
  });

  it('derives hasInstallScript from the package.json in the tarball', () => {
    const manifest = { name: 'pkg', version: '1.0.0' };
    const flagOf = (options: Parameters<typeof buildAbbreviatedManifest>[1]) =>
      buildAbbreviatedManifest(manifest, options).hasInstallScript;
    expect(flagOf({ packageJson: { scripts: { postinstall: 'node x.js' } } })).toBe(true);
    expect(flagOf({ packageJson: { scripts: { test: 'node x.js' } } })).toBeUndefined();
    expect(flagOf({ hasBindingGyp: true, packageJson: {} })).toBe(true);
    expect(flagOf({ hasBindingGyp: true, packageJson: { gypfile: false } })).toBeUndefined();
  });

  it('abbreviates packuments while keeping time for release-age aware clients', () => {
    const abbreviated = abbreviatePackument({
      _id: 'pkg',
      name: 'pkg',
      readme: 'dropped',
      'dist-tags': { latest: '1.0.0' },
      time: { modified: '2026-01-02T00:00:00.000Z', '1.0.0': '2026-01-01T00:00:00.000Z' },
      versions: { '1.0.0': { name: 'pkg', version: '1.0.0', readme: 'dropped' } },
    });
    expect(abbreviated).toEqual({
      name: 'pkg',
      'dist-tags': { latest: '1.0.0' },
      modified: '2026-01-02T00:00:00.000Z',
      time: { modified: '2026-01-02T00:00:00.000Z', '1.0.0': '2026-01-01T00:00:00.000Z' },
      versions: { '1.0.0': { name: 'pkg', version: '1.0.0' } },
    });
  });
});

describe('buildAbbreviatedManifest hasInstallScript', () => {
  it('ignores a client-declared false when lifecycle scripts exist', () => {
    const manifest = {
      name: 'a',
      version: '1.0.0',
      hasInstallScript: false,
      scripts: { postinstall: 'x' },
    };
    expect(buildAbbreviatedManifest(manifest).hasInstallScript).toBe(true);
  });

  it('ignores a client-declared true without scripts unless trusted', () => {
    const manifest = { name: 'a', version: '1.0.0', hasInstallScript: true };
    expect(buildAbbreviatedManifest(manifest).hasInstallScript).toBeUndefined();
    expect(
      buildAbbreviatedManifest(manifest, { trustDeclaredInstallScript: true }).hasInstallScript,
    ).toBe(true);
  });

  it('treats a root binding.gyp as an install script unless gypfile is false', () => {
    expect(
      buildAbbreviatedManifest({ name: 'a', version: '1.0.0' }, { hasBindingGyp: true })
        .hasInstallScript,
    ).toBe(true);
    expect(
      buildAbbreviatedManifest(
        { name: 'a', version: '1.0.0', gypfile: false },
        { hasBindingGyp: true },
      ).hasInstallScript,
    ).toBeUndefined();
  });
});
