import { describe, expect, it } from 'vite-plus/test';

import { packageFieldsFromManifest } from './package-metadata.ts';

describe('packageFieldsFromManifest', () => {
  it('keeps text fields and encodes structured ones', () => {
    const manifest = {
      description: 'demo',
      homepage: 'https://example.com',
      license: 'MIT',
      repository: { url: 'git' },
      author: 'sam',
      keywords: ['a'],
    };
    expect(packageFieldsFromManifest(JSON.stringify(manifest))).toEqual({
      description: 'demo',
      homepage: 'https://example.com',
      license: 'MIT',
      repositoryJson: '{"url":"git"}',
      authorJson: '"sam"',
      keywordsJson: '["a"]',
    });
  });

  it.each([
    ['a missing manifest', null],
    ['malformed JSON', '{'],
    ['a manifest that is not an object', '[]'],
    ['fields of the wrong type', '{"description":1,"homepage":{},"license":[],"keywords":"a"}'],
  ])('clears the fields for %s', (_name, manifestJson) => {
    expect(packageFieldsFromManifest(manifestJson)).toEqual({
      description: null,
      homepage: null,
      license: null,
      repositoryJson: null,
      authorJson: null,
      keywordsJson: '[]',
    });
  });
});
