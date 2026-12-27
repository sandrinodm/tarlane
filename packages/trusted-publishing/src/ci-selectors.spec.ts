import { describe, expect, it } from 'vite-plus/test';

import type { OidcClaims, WorkloadProviderId } from './types.ts';

import {
  ciSelectorProblem,
  isLiteralCiEnvironment,
  isSafeCiComment,
  isSafeFileSelector,
} from './ci-selectors.ts';

/**
 * Checks a normalized configuration that holds only the given claims.
 */
function problem(provider: WorkloadProviderId, claims: OidcClaims) {
  return ciSelectorProblem({
    provider,
    claims,
    claimsJson: JSON.stringify(claims),
    subjectOwnerLabel: null,
    subjectLabel: null,
    subjectOwnerId: null,
    subjectId: null,
  });
}

const FILE_PROBLEM = 'Workflow file must be a relative path without @, # or backslashes.';
const LINE_PROBLEM = 'Workflow selector must fit on a single line.';
const ENVIRONMENT_PROBLEM =
  'Environment must be a literal single-line name without CI expressions.';

describe('isSafeCiComment', () => {
  it('accepts one non-empty line without control characters', () => {
    expect(isSafeCiComment('release v1 é')).toBe(true);
    for (const value of ['', 'a\nb', 'a\rb', 'a\u0000b', 'a\u0085b', 'a\u2028b', 'a\u2029b']) {
      expect(isSafeCiComment(value)).toBe(false);
    }
  });
});

describe('isLiteralCiEnvironment', () => {
  it('refuses the expression syntax of each provider', () => {
    expect(isLiteralCiEnvironment('github', 'production')).toBe(true);
    expect(isLiteralCiEnvironment('github', 'cost-$5')).toBe(true);
    expect(isLiteralCiEnvironment('github', '${{ github.ref }}')).toBe(false);
    expect(isLiteralCiEnvironment('gitlab', 'review/app')).toBe(true);
    expect(isLiteralCiEnvironment('gitlab', '$CI_COMMIT_REF_NAME')).toBe(false);
    expect(isLiteralCiEnvironment('gitlab', '   ')).toBe(false);
  });
});

describe('isSafeFileSelector', () => {
  it('accepts relative paths and refuses ref delimiters, backslashes and absolute paths', () => {
    expect(isSafeFileSelector('publish.yml')).toBe(true);
    expect(isSafeFileSelector('ci/.gitlab-ci.yml')).toBe(true);
    for (const file of ['', '/publish.yml', 'a@b.yml', 'a#b.yml', String.raw`a\b.yml`]) {
      expect(isSafeFileSelector(file)).toBe(false);
    }
  });
});

describe('ciSelectorProblem', () => {
  it.each([
    ['github', 'workflow_ref'],
    ['gitlab', 'ci_config_ref_uri'],
  ] as const)('checks the %s environment and workflow selector', (provider, key) => {
    expect(problem(provider, {})).toBeNull();
    expect(
      problem(provider, { environment: 'production', [key]: { file: 'publish.yml' } }),
    ).toBeNull();
    expect(problem(provider, { environment: 'a\nb' })).toBe(ENVIRONMENT_PROBLEM);
    expect(problem(provider, { [key]: 'a\nb' })).toBe(LINE_PROBLEM);
    expect(problem(provider, { [key]: { file: 'a\nb' } })).toBe(LINE_PROBLEM);
    for (const file of [
      '/publish.yml',
      'publish.yml@refs/heads/main',
      'a#b.yml',
      String.raw`a\b.yml`,
    ]) {
      expect(problem(provider, { [key]: { file } })).toBe(FILE_PROBLEM);
    }

    // A full reference is compared as a whole, so it may hold a ref.
    expect(problem(provider, { [key]: 'acme/widget/publish.yml@refs/heads/main' })).toBeNull();
  });

  it('ignores providers without CI selectors', () => {
    expect(problem('circleci', { environment: 'a\nb' })).toBeNull();
    expect(problem('vercel', { environment: 'a\nb' })).toBeNull();
  });
});
