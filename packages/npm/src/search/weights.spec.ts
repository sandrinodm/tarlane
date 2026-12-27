import { expect, it } from 'vite-plus/test';

import { buildWeightedTokens } from './weights.ts';

/**
 * Joins as many distinct words as one search field may hold.
 */
function words(prefix: string): string {
  return Array.from({ length: 16 }, (_, index) => `${prefix}${index}`).join('-');
}

it('ranks the name and scope above the metadata', () => {
  const tokens = buildWeightedTokens({
    packageName: '@acme/widget',
    scope: '@acme',
    description: 'a widget for buttons',
    keywordsText: 'ui buttons',
    authorText: 'sam',
    maintainersText: 'kim',
  });
  expect(Object.fromEntries(tokens)).toEqual({
    widget: 100,
    acme: 100,
    buttons: 50,
    ui: 50,
    for: 20,
    sam: 10,
    kim: 10,
  });
});

it('keeps the strongest tokens when a package has more than 100', () => {
  const tokens = buildWeightedTokens({
    packageName: `@${words('scope')}/${words('name')}`,
    scope: `@${words('scope')}`,
    description: words('description'),
    keywordsText: words('keyword'),
    authorText: words('author'),
    maintainersText: words('maintainer'),
  });
  expect(tokens.length).toBeLessThanOrEqual(100);
  expect(tokens.filter(([, weight]) => weight === 100)).toHaveLength(32);
});
