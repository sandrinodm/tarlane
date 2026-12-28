import type { TableCell } from './table-model.ts';

import { compareRows, initialTable, searchText, tableWindow, updateTable } from './table-model.ts';

/**
 * Read a cell before its forms are enhanced. An action column can also show a plain status, which
 * stays searchable.
 */
function readCell(cell: HTMLTableCellElement): TableCell {
  return {
    text: cell.textContent,
    value:
      cell.querySelector<HTMLDataElement>(':scope > data')?.value ??
      cell.querySelector<HTMLTimeElement>(':scope > time')?.dateTime,
    controls: cell.dataset.label === 'Actions' && cell.querySelector('details') !== null,
  };
}

/**
 * Enhance a complete server table. With JavaScript disabled the same rows stay visible.
 */
export function table(root: HTMLElement) {
  const search = root.querySelector<HTMLInputElement>('.toolbar input');
  const body = root.querySelector('tbody');
  const output = root.querySelector('output');
  const pages = root.querySelector<HTMLElement>('.pages');
  if (!body || !output || !pages) {
    return;
  }

  const items = Array.from(body.rows, (row) => {
    const cells = Array.from(row.cells, readCell);
    return { row, cells, text: searchText(cells) };
  });
  const label = output.textContent.replace(/^\d+ /u, '');
  let state = updateTable(initialTable, { type: 'search', query: search?.value ?? '' });
  /**
   * Recompute the page window after a search or sort.
   */
  function refresh() {
    const { shown, total, page, count } = tableWindow(items, state, (item) => item.text);
    for (const item of items) {
      item.row.hidden = !shown.has(item);
    }

    if (output) {
      output.textContent = String(total) + ' ' + label;
    }

    if (pages) {
      pages.hidden = count < 2;
      const position = pages.querySelector('span');
      if (position) {
        position.textContent = String(page + 1) + ' / ' + String(count);
      }

      for (const button of pages.querySelectorAll('button')) {
        button.disabled = button.dataset.step === '1' ? page + 1 >= count : page === 0;
      }
    }
  }
  search?.addEventListener('input', () => {
    state = updateTable(state, { type: 'search', query: search.value });
    refresh();
  });
  for (const step of pages.querySelectorAll('button')) {
    step.addEventListener('click', () => {
      state = updateTable(state, { type: 'step', delta: Number(step.dataset.step) });
      refresh();
    });
  }

  for (const button of root.querySelectorAll<HTMLButtonElement>('[data-sort]')) {
    button.addEventListener('click', () => {
      state = updateTable(state, { type: 'sort', column: Number(button.dataset.sort) });
      for (const header of root.querySelectorAll('th')) {
        header.removeAttribute('aria-sort');
      }

      button
        .closest('th')
        ?.setAttribute('aria-sort', state.direction === 1 ? 'ascending' : 'descending');
      items.sort((a, b) => compareRows(a.cells, b.cells, state));
      for (const { row } of items) {
        body.insertBefore(row, null);
      }

      refresh();
    });
  }

  refresh();
}
