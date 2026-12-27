import { describe, expect, it } from 'vite-plus/test';

import { buildManifestSummary, hasManifestSummaryData, parseManifestSummary } from './summary.ts';

describe('manifest summary builder', () => {
  it('extracts dashboard package.json fields from a manifest', () => {
    const maintainers = [{ name: 'Admin', email: 'admin@example.test' }];
    expect(
      buildManifestSummary({
        manifest: {
          homepage: 'https://example.test/pkg',
          repository: { type: 'git', url: 'git+https://github.com/acme/pkg.git' },
          bugs: { url: 'https://github.com/acme/pkg/issues' },
          author: { name: 'Acme' },
          funding: { url: 'https://github.com/sponsors/acme' },
          packageManager: 'pnpm@10.0.0',
          type: 'module',
          main: './dist/index.js',
          module: './dist/index.mjs',
          types: './dist/index.d.ts',
          exports: { '.': './dist/index.js' },
          bin: { pkg: './bin/pkg.js' },
          engines: { node: '>=22' },
          os: ['darwin', 'linux'],
          cpu: ['arm64', 'x64'],
        },
        maintainers,
      }),
    ).toEqual({
      homepage: 'https://example.test/pkg',
      repository: { type: 'git', url: 'git+https://github.com/acme/pkg.git' },
      bugs: { url: 'https://github.com/acme/pkg/issues' },
      author: { name: 'Acme' },
      funding: { url: 'https://github.com/sponsors/acme' },
      maintainers,
      packageManager: 'pnpm@10.0.0',
      type: 'module',
      main: './dist/index.js',
      module: './dist/index.mjs',
      types: './dist/index.d.ts',
      exports: { '.': './dist/index.js' },
      bin: { pkg: './bin/pkg.js' },
      engines: { node: '>=22' },
      os: ['darwin', 'linux'],
      cpu: ['arm64', 'x64'],
    });
  });

  it('ignores malformed scalar, array, and record fields', () => {
    expect(
      buildManifestSummary({
        manifest: {
          homepage: ['https://example.test/pkg'],
          packageManager: { name: 'pnpm' },
          type: false,
          main: 123,
          module: null,
          types: ['index.d.ts'],
          typings: './types/index.d.ts',
          engines: {
            node: '>=22',
            pnpm: 10,
            bun: null,
          },
          os: ['darwin', 123, null, 'linux'],
          cpu: ['arm64', false, 'x64'],
        },
        maintainers: [],
      }),
    ).toMatchObject({
      homepage: null,
      packageManager: null,
      type: null,
      main: null,
      module: null,
      types: './types/index.d.ts',
      engines: { node: '>=22' },
      os: ['darwin', 'linux'],
      cpu: ['arm64', 'x64'],
    });
  });
});

describe('manifest summary parsing', () => {
  it('round-trips a stored summary and rejects non-object JSON', () => {
    const summary = buildManifestSummary({
      manifest: {
        homepage: 'https://example.test',
        engines: { node: '>=22' },
        fn: () => undefined,
      },
      maintainers: [{ name: 'Admin' }],
    });
    expect(parseManifestSummary(JSON.stringify(summary))).toEqual(summary);
    expect(parseManifestSummary('[]')).toBeNull();
    expect(parseManifestSummary('not json')).toBeNull();
    expect(parseManifestSummary(null)).toBeNull();
  });

  it('detects summaries without any package.json metadata', () => {
    expect(hasManifestSummaryData(buildManifestSummary({ manifest: {}, maintainers: [] }))).toBe(
      false,
    );
    expect(
      hasManifestSummaryData(
        buildManifestSummary({ manifest: { main: 'index.js' }, maintainers: [] }),
      ),
    ).toBe(true);
  });
});
