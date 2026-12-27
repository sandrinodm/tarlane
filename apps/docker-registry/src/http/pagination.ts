/**
 * Largest page the list endpoints (tags, catalog, referrers) return. A larger or absent `n` is
 * clamped to it and the response carries a `Link` header for the next page, which the distribution
 * spec allows servers to do.
 */
const MAX_PAGE_SIZE = 1000;

/**
 * Applies the page size cap to a requested `n`; an absent `n` gets the cap.
 */
export function clampPageSize(requested: number | null): number {
  return Math.min(requested ?? MAX_PAGE_SIZE, MAX_PAGE_SIZE);
}
