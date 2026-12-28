import { expect, it } from '@effect/vitest';

import { localDestination } from './shell.ts';

it('keeps form and finder navigation on the dashboard origin', () => {
  const origin = 'https://registry.example';
  expect(localDestination('/npm/tokens?new=1#token', origin)).toBe(
    origin + '/npm/tokens?new=1#token',
  );
  for (const href of [
    '//other.example',
    'https://registry.example:444',
    'https://user@registry.example',
    'javascript:alert(1)',
    'blob:https://registry.example/id',
    'https://[',
  ]) {
    expect(localDestination(href, origin)).toBeUndefined();
  }
});
