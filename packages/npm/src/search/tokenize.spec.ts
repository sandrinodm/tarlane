import { describe, expect, it } from 'vite-plus/test';

import { tokenizeSearchText } from './tokenize.ts';

describe('tokenizeSearchText', () => {
  it('tokenizes package names and scoped names', () => {
    expect(tokenizeSearchText('@scope/pkg-name')).toEqual(['scope', 'pkg', 'name']);
    expect(tokenizeSearchText('A small_registry.package')).toEqual([
      'small',
      'registry',
      'package',
    ]);
  });

  it('caps search tokens derived from a single query', () => {
    const text = Array.from({ length: 40 }, (_, index) => `token${index}`).join(' ');
    expect(tokenizeSearchText(text)).toHaveLength(16);
  });
});
