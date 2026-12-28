/**
 * Table state is local to one server-rendered result set. A changed sort or query starts at the
 * first page. Server cursors still govern which results the viewer may see.
 */
export const initialTable = {
  /**
   * Zero-based page in the filtered result set.
   */
  page: 0,

  /**
   * Header index or -1 to preserve the original order.
   */
  column: -1,

  /**
   * Multiplier for the locale-aware comparison of cell values.
   */
  direction: 1,

  /**
   * Normalized text used for matching rows.
   */
  query: '',
};

/**
 * Interaction independent of the DOM and the table's row type.
 */
type Action =
  | { type: 'search'; query: string }
  | { type: 'sort'; column: number }
  | { type: 'step'; delta: number };

/**
 * Apply one input without mutating the state held by another table.
 */
export function updateTable(state: typeof initialTable, action: Action): typeof initialTable {
  if (action.type === 'search') {
    return { ...state, query: action.query.trim().toLowerCase(), page: 0 };
  }
  if (action.type === 'sort') {
    return {
      ...state,
      column: action.column,
      direction: action.column === state.column ? -state.direction : 1,
      page: 0,
    };
  }

  return { ...state, page: Math.max(0, state.page + action.delta) };
}

/**
 * What sorting and filtering read from one rendered cell.
 */
export type TableCell = {
  /**
   * Visible text.
   */
  text: string;

  /**
   * Exact value behind formatted text, such as a byte count or an instant.
   */
  value?: string | undefined;

  /**
   * Whether the cell holds controls, whose labels say nothing about the row.
   */
  controls: boolean;
};

/**
 * Text a filter matches. Cells stay separate so a query cannot match across two columns.
 */
export function searchText(cells: ReadonlyArray<TableCell>) {
  return cells.flatMap((cell) => (cell.controls ? [] : [cell.text])).join('\n');
}

/**
 * Numbers inside text compare by magnitude, so byte counts and version numbers sort naturally.
 */
const order = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/**
 * Compare two rows on the sorted column, preferring exact values over formatted text.
 */
export function compareRows(
  a: ReadonlyArray<TableCell>,
  b: ReadonlyArray<TableCell>,
  { column, direction }: Pick<typeof initialTable, 'column' | 'direction'>,
) {
  const [left, right] = [a[column], b[column]];
  return (
    direction * order.compare(left?.value ?? left?.text ?? '', right?.value ?? right?.text ?? '')
  );
}

/**
 * Compute the current page and visible rows together to keep the count and pager consistent.
 */
export function tableWindow<A>(
  items: ReadonlyArray<A>,
  state: typeof initialTable,
  text: (item: A) => string,
) {
  const size = 20;
  const matches = state.query
    ? items.filter((item) => text(item).toLowerCase().includes(state.query))
    : items;
  const count = Math.ceil(matches.length / size);
  const page = Math.max(0, Math.min(state.page, count - 1));
  return {
    page,
    count,
    total: matches.length,
    shown: new Set(matches.slice(page * size, (page + 1) * size)),
  };
}
