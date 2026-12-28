import { expect, it } from 'vite-plus/test';

import type { TableCell } from './table-model.ts';

import { compareRows, initialTable, searchText, tableWindow, updateTable } from './table-model.ts';

/**
 * One data cell, with the exact value behind its text when there is one.
 */
function cell(text: string, value?: string): TableCell {
  return { text, value, controls: false };
}

it('sorts sizes by byte count and plain text by its numbers', () => {
  const rows = [
    [cell('v10'), cell('2 MiB', '2097152')],
    [cell('v9'), cell('900 KiB', '921600')],
    [cell('v1'), cell('1,023 B', '1023')],
  ];
  const sorted = (column: number, direction: number) =>
    rows
      .toSorted((a, b) => compareRows(a, b, { column, direction }))
      .map((row) => row[column]?.text);
  expect(sorted(1, 1)).toEqual(['1,023 B', '900 KiB', '2 MiB']);
  expect(sorted(1, -1)).toEqual(['2 MiB', '900 KiB', '1,023 B']);
  expect(sorted(0, 1)).toEqual(['v1', 'v9', 'v10']);
});

it('filters on row data and ignores the labels of row controls', () => {
  const editor = { text: 'Manage Read Publish Stage', controls: true };
  const rows = [
    [cell('Nightly'), cell('read'), editor],
    [cell('Release'), cell('publish, stage'), editor],
    [cell('Old'), cell('read'), cell('deleted')],
  ];
  const matches = (query: string) =>
    Array.from(
      tableWindow(rows, updateTable(initialTable, { type: 'search', query }), searchText).shown,
      (row) => row[0]?.text,
    );
  expect(matches('publish')).toEqual(['Release']);
  expect(matches('read')).toEqual(['Nightly', 'Old']);
  expect(matches('deleted')).toEqual(['Old']);
  expect(matches('manage')).toEqual([]);
});

it('resets the page on search and sort and toggles only the active column', () => {
  const next = updateTable(initialTable, { type: 'step', delta: 1 });
  const rows = Array.from({ length: 24 }, (_, i) => 'Row ' + i);
  expect(tableWindow(rows, next, String).shown.size).toBe(4);
  const filtered = updateTable(next, { type: 'search', query: ' ROW 2 ' });
  expect(tableWindow(rows, filtered, String)).toMatchObject({ page: 0, count: 1, total: 5 });
  const sorted = updateTable(next, { type: 'sort', column: 1 });
  expect(sorted).toMatchObject({ page: 0, direction: 1 });
  expect(updateTable(sorted, { type: 'sort', column: 1 }).direction).toBe(-1);
  expect(updateTable(sorted, { type: 'sort', column: 2 }).direction).toBe(1);
  expect(initialTable.column).toBe(-1);
});
