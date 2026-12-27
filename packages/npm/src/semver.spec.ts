import semver from 'semver';
import { describe, expect, it } from 'vite-plus/test';

import {
  isPublishedAs,
  isValidSemverRange,
  isValidSemverVersion,
  maxSatisfyingVersion,
} from './semver.ts';

describe('isPublishedAs', () => {
  it.each(['1.2.3', 'v1.2.3', '=1.2.3', ' 1.2.3 ', '1.2.3+build.5'])(
    'treats %j as version 1.2.3',
    (declared) => {
      expect(isPublishedAs(declared, '1.2.3')).toBe(true);
    },
  );

  it.each(['1.2.4', '1.2', '', 'latest', `1.2.3+${'a'.repeat(300)}`])(
    'does not treat %j as version 1.2.3',
    (declared) => {
      expect(isPublishedAs(declared, '1.2.3')).toBe(false);
    },
  );
});

describe('package SemVer validation', () => {
  it.each([
    '0.0.0',
    '1.2.3',
    '10.20.30',
    '1.0.0-alpha',
    '1.0.0-alpha.1',
    '1.0.0-0.3.7',
    '1.0.0-x-y-z.--',
    '1.0.0+build',
    '1.0.0+build.1',
    '1.0.0-alpha+build.1',
    '1.0.0-rc.1+build-123',
    '1.0.0-0a',
    '1.0.0-0a.1',
    '1.0.0-0-',
    '1.0.0-20261026abc',
    '0.0.0-3f2a9c1',
    '1.0.0-x.7.z.92',
    '1.0.0-rc.1+build.5',
  ])('accepts strict SemVer version %s', (version) => {
    expect(isValidSemverVersion(version)).toBe(true);
  });

  it.each([
    '',
    '1',
    '1.2',
    '1.2.3.4',
    'v1.2.3',
    '=1.2.3',
    ' 1.2.3',
    '1.2.3 ',
    '01.2.3',
    '1.02.3',
    '1.2.03',
    '1.2.x',
    '1.2.3-',
    '1.2.3-alpha.',
    '1.2.3-.alpha',
    '1.2.3-01',
    '1.2.3-alpha.01',
    '1.2.3+',
    '1.2.3+build.',
    '1.2.3+build..meta',
    '1.2.3+meta_data',
    '1.0.0-00',
    '99999999999999999999.0.0',
    `1.0.0-${'a'.repeat(260)}`,
  ])('rejects non-strict SemVer version %s', (version) => {
    expect(isValidSemverVersion(version)).toBe(false);
  });

  it('agrees with node-semver on a corpus of candidate versions', () => {
    const corpus = [
      '1.0.0-0a',
      '1.0.0-01a',
      '1.0.0-01',
      '1.0.0-0',
      '1.0.0--',
      '1.0.0-a.0b.00',
      '1.0.0+0',
      '1.0.0+01',
      '9007199254740991.0.0',
      '9007199254740992.0.0',
      '1.0.0-a_b',
      'v1.0.0',
      '=1.0.0',
      ' 1.0.0',
    ];
    for (const version of corpus) {
      expect([version, isValidSemverVersion(version)]).toEqual([
        version,
        semver.valid(version) !== null && !/^[v=\s]/.test(version),
      ]);
    }
  });
});

describe('maxSatisfyingVersion', () => {
  it('returns the highest version matching a range', () => {
    expect(maxSatisfyingVersion(['1.0.0', '1.2.0', '2.0.0', '1.3.0-beta.1'], '^1.0.0')).toBe(
      '1.2.0',
    );
    expect(maxSatisfyingVersion(['1.0.0', '1.3.0-beta.1'], '>=1.3.0-beta.0')).toBe('1.3.0-beta.1');
  });

  it('returns null for invalid ranges and misses', () => {
    expect(maxSatisfyingVersion(['1.0.0'], 'latest')).toBeNull();
    expect(maxSatisfyingVersion(['1.0.0'], '^2')).toBeNull();
  });

  it('refuses a range longer than 256 characters', () => {
    const range = Array.from({ length: 40 }, () => '^1.0.0').join('||');
    expect(maxSatisfyingVersion(['1.0.0'], range.slice(0, 254))).toBe('1.0.0');
    expect(maxSatisfyingVersion(['1.0.0'], range)).toBeNull();
  });

  it('detects ranges that cannot be used as dist-tags', () => {
    expect(isValidSemverRange('1.x')).toBe(true);
    expect(isValidSemverRange('beta')).toBe(false);
  });
});
