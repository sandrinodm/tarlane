import { maxLengthMessage } from '@/input-limits.ts';
import { Schema } from 'effect';

/**
 * Separators between items of a typed list: commas and any whitespace.
 */
const LIST_SEPARATOR_PATTERN = /[\s,]+/u;

/**
 * Splits a comma or whitespace separated list, dropping empty items.
 */
export function splitList(value: string): Array<string> {
  return value
    .split(LIST_SEPARATOR_PATTERN)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/**
 * Check that fails with the dashboard's over-length message for a named field.
 */
export function maxLengthCheck(label: string, limit: number) {
  return Schema.isMaxLength(limit, { message: maxLengthMessage(label, limit) });
}
