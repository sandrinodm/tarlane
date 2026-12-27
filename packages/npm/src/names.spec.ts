import { describe, expect, it } from 'vite-plus/test';

import { parsePackageName as baselineParsePackageName } from './names-baseline.fixture.ts';
import { decodePackageSegment, newPackageNameProblem, parsePackageName } from './names.ts';

describe('package name helpers', () => {
  it('decodes valid package route segments', () => {
    expect(decodePackageSegment('left-pad')).toBe('left-pad');
    expect(decodePackageSegment('%40Scope%2FPkg')).toBe('@Scope/Pkg');
  });

  it('returns null for malformed percent encoding', () => {
    expect(decodePackageSegment('%E0%A4%A')).toBeNull();
  });

  it('parses and normalizes unscoped package names', () => {
    expect(parsePackageName('Left-Pad')).toEqual({
      name: 'left-pad',
      requestedName: 'Left-Pad',
      normalizedName: 'left-pad',
      scope: null,
      unscopedName: 'left-pad',
    });
  });

  it('parses and normalizes encoded scoped package names', () => {
    expect(parsePackageName('%40Scope%2FPkg')).toEqual({
      name: '@scope/pkg',
      requestedName: '@scope/Pkg',
      normalizedName: '@scope/pkg',
      scope: '@scope',
      unscopedName: 'pkg',
    });
  });

  it('parses and normalizes slash-form scoped package names', () => {
    expect(parsePackageName('@Scope', 'Pkg')).toEqual({
      name: '@scope/pkg',
      requestedName: '@scope/Pkg',
      normalizedName: '@scope/pkg',
      scope: '@scope',
      unscopedName: 'pkg',
    });
  });

  it.each([
    ['scoped name without package', '@scope', undefined],
    ['scoped name with empty package', '@scope%2F', undefined],
    ['unscoped name containing a slash', 'pkg/name', undefined],
    ['hidden package name', '.hidden', undefined],
    ['malformed percent encoding', '%E0%A4%A', undefined],
  ])('rejects %s', (_label, firstSegment, secondSegment) => {
    expect(parsePackageName(firstSegment, secondSegment)).toBeNull();
  });

  it.each([
    ['slash form', '@scope', '_pkg'],
    ['encoded form', '%40scope%2F_pkg', undefined],
  ])(
    'accepts a scoped package name beginning with an underscore in %s',
    (_label, first, second) => {
      expect(parsePackageName(first, second)?.name).toBe('@scope/_pkg');
    },
  );

  it.each([
    ['dot segment', '@scope', '..'],
    ['single dot', '@scope', '.'],
    ['leading dot', '@scope', '.hidden'],
    ['leading tilde', '@scope', '~pkg'],
    ['encoded traversal', '%40scope%2F..%2Fx', undefined],
    ['reserved name', '@scope', 'node_modules'],
  ])('keeps rejecting an unsafe scoped package component: %s', (_label, first, second) => {
    expect(parsePackageName(first, second)).toBeNull();
  });

  it('rejects Unicode characters that could case-fold into ASCII package names', () => {
    expect(parsePackageName('%E2%84%AAoa')).toBeNull();
  });

  it.each(['_pkg', '~pkg', 'node_modules', 'favicon.ico'])(
    'rejects npm-invalid or reserved package name %s',
    (packageName) => {
      expect(parsePackageName(packageName)).toBeNull();
    },
  );
});

describe('newPackageNameProblem', () => {
  it('accepts ordinary names', () => {
    expect(newPackageNameProblem('left-pad')).toBeNull();
    expect(newPackageNameProblem('@acme/http')).toBeNull();
  });

  it('rejects names npm refuses for new packages', () => {
    expect(newPackageNameProblem(`a${'b'.repeat(214)}`)).toMatch(/longer than 214/);
    expect(newPackageNameProblem('Left-Pad')).toMatch(/capital/);
    expect(newPackageNameProblem('pad(left)')).toMatch(/special characters/);
    expect(newPackageNameProblem('http')).toMatch(/core module/);
  });
});

describe('baseline name parser compatibility', () => {
  it('differs only for the explicit scoped underscore additions across generated names', () => {
    const parts = [
      'pkg',
      'Pkg',
      '1',
      '-',
      '_',
      '.',
      '~',
      'node_modules',
      'favicon.ico',
      ...[206, 207, 208, 213, 214, 215].map((length) => 'a'.repeat(length)),
    ];
    const decorated = new Set<string>();
    for (const part of parts) {
      decorated.add(part);
      for (const edge of ['-', '_', '.', '~', '1']) {
        decorated.add(edge + part);
        decorated.add(part + edge);
      }
    }

    const expectedDifferences: Array<string> = [];
    const actualDifferences: Array<string> = [];
    const unexpectedBaselineMatches: Array<string> = [];
    const unexpectedCurrentNames: Array<string> = [];
    for (const part of decorated) {
      const inputs: Array<[string, string?]> = [[part]];
      for (const scope of ['scope', 'Scope', '-scope', '_scope', '.scope', '~scope', '1']) {
        inputs.push(
          [`@${scope}`, part],
          [`@${scope}/${part}`],
          [`%40${scope}%2F${part}`],
          [`%40${scope}%2f${part}`],
        );
      }

      for (const [first, second] of inputs) {
        const key = JSON.stringify([first, second]);
        const baseline = baselineParsePackageName(first, second);
        const current = parsePackageName(first, second);
        const scope = decodeURIComponent(first).split('/')[0] ?? '';
        // This is the complete allowlist of intentional differences. All other outputs must
        // match the baseline byte for byte.
        if (
          scope.startsWith('@') &&
          ['@scope', '@Scope', '@-scope', '@1'].includes(scope) &&
          part.startsWith('_')
        ) {
          expectedDifferences.push(key);
          if (baseline !== null) {
            unexpectedBaselineMatches.push(key);
          }

          if (current?.unscopedName !== part.toLowerCase()) {
            unexpectedCurrentNames.push(key);
          }
        }

        if (JSON.stringify(current) !== JSON.stringify(baseline)) {
          actualDifferences.push(key);
        }
      }
    }

    expect(unexpectedBaselineMatches).toEqual([]);
    expect(unexpectedCurrentNames).toEqual([]);
    expect(actualDifferences).toEqual(expectedDifferences);
    expect(expectedDifferences.length).toBeGreaterThan(0);
  });
});
