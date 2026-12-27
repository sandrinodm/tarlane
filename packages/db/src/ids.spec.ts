import { describe, expect, it } from 'vite-plus/test';

import {
  GENERATED_ID_ALPHABET,
  GENERATED_ID_LENGTH,
  generateId,
  generatePrefixedId,
} from './ids.ts';

describe('generated ids', () => {
  it('uses only lowercase letters, uppercase letters, and numbers', () => {
    const id = generateId();
    expect(id).toHaveLength(GENERATED_ID_LENGTH);
    expect(id).toMatch(/^[A-Za-z0-9]+$/);
  });

  it('uses a nanoid alphabet without special characters', () => {
    expect(GENERATED_ID_ALPHABET).toBe(
      '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz',
    );
  });

  it('keeps prefixed ids in Stripe format', () => {
    const id = generatePrefixedId('evt');
    expect(id).toHaveLength('evt'.length + 1 + GENERATED_ID_LENGTH);
    expect(id).toMatch(/^evt_[A-Za-z0-9]+$/);
  });

  it('rejects prefixes outside Stripe-style lowercase format', () => {
    expect(() => generatePrefixedId('evt_')).toThrow(
      'ID prefix must contain only lowercase ASCII letters and numbers',
    );
  });
});
