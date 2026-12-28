import type { H } from './document.ts';

import { link, query } from './elements.ts';
/**
 * A stable keyset cursor uses both the time and the unique row identifier.
 */
export function cursor(url: URL) {
  const id = url.searchParams.get('before');
  return id ? { before: { id, createdAt: Number(url.searchParams.get('time')) } } : {};
}

/**
 * Preserve the route when paging through older audit events and credentials.
 */
export function older(h: H, url: URL, more: boolean, last?: { id: string; createdAt: number }) {
  return h.div
    .class('line')
    .children(
      url.searchParams.has('before') && link(h, url.pathname, '← Newest'),
      more &&
        last &&
        link(h, query(url, { time: String(last.createdAt), before: last.id }), 'Older records →'),
    );
}
