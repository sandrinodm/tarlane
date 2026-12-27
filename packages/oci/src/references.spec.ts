import { describe, expect, it } from 'vite-plus/test';

import { parseReference, parseRepositoryName } from './references.ts';

const digest = `sha256:${'b'.repeat(64)}`;

describe('parseRepositoryName', () => {
  it('accepts Docker repository paths', () => {
    expect(parseRepositoryName('team/api')).toBe('team/api');
    expect(parseRepositoryName('library/alpine')).toBe('library/alpine');
    expect(parseRepositoryName('company/platform/service')).toBe('company/platform/service');
  });

  it('rejects path traversal, uppercase host-like fragments, and empty segments', () => {
    expect(parseRepositoryName('../api')).toBeNull();
    expect(parseRepositoryName('Registry.IO/team/api')).toBeNull();
    expect(parseRepositoryName('team//api')).toBeNull();
    expect(parseRepositoryName('/team/api')).toBeNull();
    expect(parseRepositoryName('team/api/')).toBeNull();
  });
});

describe('parseReference', () => {
  it('parses Docker tags and sha256 digests', () => {
    expect(parseReference('latest')).toEqual({ type: 'tag', value: 'latest' });
    expect(parseReference('v1.2.3-alpine')).toEqual({ type: 'tag', value: 'v1.2.3-alpine' });
    expect(parseReference(digest)).toEqual({ type: 'digest', value: digest });
  });

  it('accepts sha512 digest references', () => {
    expect(parseReference(`sha512:${'c'.repeat(128)}`)).toEqual({
      type: 'digest',
      value: `sha512:${'c'.repeat(128)}`,
    });
  });

  it('rejects invalid tags and unsupported digests', () => {
    expect(parseReference('bad/tag')).toBeNull();
    expect(parseReference('-bad')).toBeNull();
    expect(parseReference(`sha384:${'c'.repeat(96)}`)).toBeNull();
  });
});
