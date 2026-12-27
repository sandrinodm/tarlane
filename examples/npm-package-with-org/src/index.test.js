import assert from 'node:assert/strict';
import { test } from 'node:test';

import { greet } from './index.js';

void test('greets the provided name', () => {
  assert.equal(greet('tarlane'), 'hello, tarlane');
});
