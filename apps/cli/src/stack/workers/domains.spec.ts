import { expect, it } from '@effect/vitest';

import { domainProps } from './domains.ts';

it('disables workers.dev and version previews when a custom domain is configured', () => {
  expect(domainProps('npm.example.com')).toEqual({
    domain: 'npm.example.com',
    workersDev: false,
  });
});

it('keeps the stable workers.dev route and disables version previews without a custom domain', () => {
  expect(domainProps(undefined)).toEqual({
    workersDev: { enabled: true, previewsEnabled: false },
  });
});
