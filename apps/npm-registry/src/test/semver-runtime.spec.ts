import { isValidSemverRange, maxSatisfyingVersion } from '@tarlane/npm';
import { expect, it } from 'vitest';

it('recognizes version and range selectors inside workerd', () => {
  expect(isValidSemverRange('1.2.3')).toBe(true);
  expect(maxSatisfyingVersion(['1.0.0', '1.2.3'], '^1.0.0')).toBe('1.2.3');
});
