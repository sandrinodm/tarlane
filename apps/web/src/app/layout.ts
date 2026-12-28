import type { CurrentUser } from '@/features/login/model.ts';
import type { H } from '@/ui/document.ts';
import type { Load, Screen } from '@/ui/elements.ts';

import { renderPage } from '@/ui/document.ts';
import { link, wordmark } from '@/ui/elements.ts';
import { Effect } from 'effect';

/**
 * Sections and their ordered navigation destinations.
 */
const groups = [
  ['Workspace', ['Overview', '/'], ['Activity', '/audit-logs']],
  [
    'npm',
    ['Packages', '/npm/packages'],
    ['Organizations', '/npm/organizations'],
    ['Releases', '/npm/releases'],
    ['Tokens', '/npm/tokens'],
    ['Setup', '/npm/registry'],
  ],
  [
    'Docker',
    ['Images', '/docker/images'],
    ['Operations', '/docker/operations'],
    ['Activity', '/docker/audit'],
    ['Tokens', '/docker/tokens'],
    ['Setup', '/docker/registry'],
  ],
  [
    'Access',
    ['Users', '/users'],
    ['Workloads', '/workloads'],
    ['Login providers', '/login-providers'],
  ],
] as const;

/**
 * Main navigation, local section navigation and account controls.
 */
function shell(h: H, user: CurrentUser, url: URL, page: Screen) {
  /**
   * Match both the collection and its detail URLs.
   */
  const current = (route: string) => url.pathname === route || url.pathname.startsWith(route + '/');
  /**
   * Keep the administrator-only guide out of both navigation surfaces for members.
   */
  const visible = (route: string) => user.role === 'admin' || route !== '/login-providers';
  const group =
    groups.find(([, ...items]) => items.some(([, route]) => current(route))) ?? groups[0];
  return h.div.class('workspace').children(
    h.a.class('skip').attr('href', '#main').children('Skip to content'),
    h.header
      .class('mast')
      .children(
        h.div
          .class('wrap')
          .children(
            wordmark(h),
            h.nav
              .attr('aria-label', 'Main')
              .children(
                groups.map((g) =>
                  h.a
                    .attrs({ href: g[1][1], 'aria-current': group === g ? 'page' : 'false' })
                    .children(g[0]),
                ),
              ),
            h.button
              .class('jump')
              .attrs({ type: 'button', 'aria-label': 'Jump to a page', 'data-jump': '' })
              .children('Find', h.kbd.children('⌘ K')),
            h.details
              .class('account')
              .children(
                h.summary
                  .attr('aria-label', 'Account')
                  .children((user.displayName || user.email).slice(0, 2).toUpperCase()),
                h.div.children(
                  h.strong.children(user.email),
                  h.small.children(user.role),
                  link(h, '/users/' + encodeURIComponent(user.id), 'Profile & sessions'),
                  h.form
                    .attrs({ method: 'post', action: '/api/auth/logout' })
                    .children(h.button.children('Sign out')),
                ),
              ),
          ),
      ),
    h.dialog
      .attr('id', 'finder')
      .children(
        h.form.attr('method', 'dialog').children(h.button.children('Close ×')),
        h.nav.children(
          groups.flatMap(([label, ...items]) =>
            items.map(([name, to]) => visible(to) && link(h, to, label + ' / ' + name)),
          ),
        ),
      ),
    h.main
      .class('wrap')
      .attr('id', 'main')
      .children(
        h.nav
          .class('subnav')
          .attr('aria-label', group[0])
          .children(
            group
              .slice(1)
              .map((item) =>
                typeof item === 'string' || !visible(item[1])
                  ? null
                  : h.a
                      .attrs({ href: item[1], 'aria-current': current(item[1]) ? 'page' : 'false' })
                      .children(item[0]),
              ),
          ),
        h.div
          .class('title')
          .children(
            h.h1.children(page.title),
            h.span.class('edition').children(group[0], ' / ', user.role),
          ),
        page.draw(h),
      ),
    h.footer
      .class('wrap')
      .children(h.span.children('Tarlane  /  Private registry'), h.span.children('Times in UTC')),
  );
}

/**
 * Request-specific document. Only static asset references appear outside the escaped view.
 */
export const documentResponse = Effect.fn('Dashboard.documentResponse')(function* (
  page: Screen,
  url: URL,
  user?: CurrentUser,
  status: number = 200,
): Load<Response> {
  const html = yield* renderPage((h) => (user ? shell(h, user, url, page) : page.draw(h)));
  const entry =
    import.meta.env.DEV && !import.meta.env.TEST ? '/src/browser/entry.ts' : '/dashboard.js';
  const title = page.title.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · Tarlane</title><link rel="icon" href="/favicon.svg"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><meta name="theme-color" content="#f8f8f3"><link rel="stylesheet" href="/registry.css"><script type="module" src="${entry}"></script></head><body>${html}</body></html>`,
    {
      status,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store' },
    },
  );
});
