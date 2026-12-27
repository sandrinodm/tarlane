import { describe, expect, it } from 'vitest';

import {
  filterPackumentByReleaseAge,
  isTarballAllowedByPackument,
  resolveManifestFromPackument,
} from './release-age.ts';

describe('release age helpers', () => {
  it('removes versions younger than the configured age and retargets latest', () => {
    const filtered = filterPackumentByReleaseAge(
      {
        name: 'example',
        versions: {
          '1.0.0': { version: '1.0.0' },
          '2.0.0': { version: '2.0.0' },
        },
        'dist-tags': {
          latest: '2.0.0',
          beta: '2.0.0',
          stable: '1.0.0',
        },
        time: {
          created: '2026-05-01T00:00:00.000Z',
          modified: '2026-05-20T00:00:00.000Z',
          '1.0.0': '2026-05-01T00:00:00.000Z',
          '2.0.0': '2026-05-20T00:00:00.000Z',
        },
      },
      {
        minReleaseAgeSeconds: 604_800,
        nowMs: Date.parse('2026-05-22T12:00:00.000Z'),
      },
    );
    expect(filtered.versions).toEqual({
      '1.0.0': { version: '1.0.0' },
    });
    expect(filtered['dist-tags']).toEqual({
      latest: '1.0.0',
      stable: '1.0.0',
    });
    expect(filtered.time).toEqual({
      created: '2026-05-01T00:00:00.000Z',
      modified: '2026-05-20T00:00:00.000Z',
      '1.0.0': '2026-05-01T00:00:00.000Z',
    });
  });

  it('fails closed for versions without parseable release times', () => {
    const filtered = filterPackumentByReleaseAge(
      {
        versions: {
          '1.0.0': { version: '1.0.0' },
        },
        'dist-tags': {
          latest: '1.0.0',
        },
        time: {
          '1.0.0': 'not-a-date',
        },
      },
      {
        minReleaseAgeSeconds: 1,
        nowMs: Date.parse('2026-05-22T12:00:00.000Z'),
      },
    );
    expect(filtered.versions).toEqual({});
    expect(filtered['dist-tags']).toEqual({});
  });

  it('returns the exact original object identity when minReleaseAgeSeconds is 0', () => {
    const packument = {
      versions: {
        '1.0.0': { version: '1.0.0' },
      },
    };
    expect(filterPackumentByReleaseAge(packument, { minReleaseAgeSeconds: 0 })).toBe(packument);
  });

  it('resolves both dist-tags and concrete versions and returns null for missing versions', () => {
    const packument = {
      versions: {
        '1.0.0': { version: '1.0.0' },
        '2.0.0': { version: '2.0.0' },
      },
      'dist-tags': {
        latest: '2.0.0',
      },
    };
    expect(resolveManifestFromPackument(packument, 'latest')).toEqual({
      version: '2.0.0',
      manifest: { version: '2.0.0' },
    });
    expect(resolveManifestFromPackument(packument, '1.0.0')).toEqual({
      version: '1.0.0',
      manifest: { version: '1.0.0' },
    });
    expect(resolveManifestFromPackument(packument, 'missing')).toBeNull();
  });

  it('validates tarball name and version against a filtered packument', () => {
    const packument = filterPackumentByReleaseAge(
      {
        versions: {
          '1.0.0': {
            version: '1.0.0',
            dist: {
              tarball: 'https://registry.example.test/example/-/example-1.0.0.tgz',
            },
          },
          '2.0.0': {
            version: '2.0.0',
            dist: {
              tarball: 'https://registry.example.test/example/-/example-2.0.0.tgz',
            },
          },
        },
        time: {
          '1.0.0': '2026-05-01T00:00:00.000Z',
          '2.0.0': '2026-05-20T00:00:00.000Z',
        },
      },
      {
        minReleaseAgeSeconds: 604_800,
        nowMs: Date.parse('2026-05-22T12:00:00.000Z'),
      },
    );
    expect(isTarballAllowedByPackument(packument, '1.0.0', 'example-1.0.0.tgz')).toBe(true);
    expect(isTarballAllowedByPackument(packument, '2.0.0', 'example-2.0.0.tgz')).toBe(false);
    expect(isTarballAllowedByPackument(packument, '1.0.0', 'example-2.0.0.tgz')).toBe(false);
  });
});
