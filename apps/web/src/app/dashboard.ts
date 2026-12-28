import type { Context, Load, Screen } from '@/ui/elements.ts';

import { activity } from '@/features/activity/page.ts';
import { operations } from '@/features/images/operations/page.ts';
import { image, images } from '@/features/images/page.ts';
import { requireUserHandler } from '@/features/login/operations.server.ts';
import { login } from '@/features/login/page.ts';
import { loginProviders } from '@/features/login/providers.ts';
import { organization, organizations } from '@/features/organizations/page.ts';
import { overview } from '@/features/overview/page.ts';
import { packageDetail, packages } from '@/features/packages/page.ts';
import { releases } from '@/features/releases/page.ts';
import { dockerGuide, npmGuide } from '@/features/setup/page.ts';
import { dockerTokens, npmTokens } from '@/features/tokens/page.ts';
import { profile, users } from '@/features/users/page.ts';
import { workload, workloads } from '@/features/workloads/page.ts';
import { TARLANE_NPM_AUTH_SCRIPT } from '@/features/workloads/snippets.ts';
import { runDashboard } from '@/server/runtime/bridge.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { isClientFacing, NotFound, Redirect } from '@/server/runtime/errors.server.ts';
import { nowSeconds } from '@/server/utils.server.ts';
import { link, path } from '@/ui/elements.ts';
import { Effect, Schema } from 'effect';

import { documentResponse } from './layout.ts';
import { write } from './mutations.ts';

/**
 * Deep links preserve escaped scopes and repository separators without decoding twice.
 */
function coordinate(value: string) {
  try {
    const decoded = decodeURIComponent(value);
    if (decoded.length > 1024 || !decoded || decoded.includes('\0')) {
      return undefined;
    }

    return decoded;
  } catch {
    return undefined;
  }
}

/**
 * Every page has one canonical path. Query parameters select a view within that page.
 */
const page = Effect.fn('Dashboard.page')(function* (ctx: Context): Load<Screen> {
  const { url } = ctx;
  const now = yield* nowSeconds;
  if (url.pathname === '/') {
    return yield* overview(url, now);
  }

  if (url.pathname === '/login-providers') {
    if (ctx.user.role !== 'admin') {
      return yield* new NotFound();
    }

    return yield* loginProviders(url);
  }

  return yield* listPage(ctx, now);
});

/**
 * Match collection paths before resolving a resource identifier.
 */
function listPage(ctx: Context, now: number) {
  const { url } = ctx;
  switch (url.pathname) {
    case '/audit-logs':
      return activity(url, false);
    case '/docker/audit':
      return activity(url, true);
    case '/docker/images':
      return images(url);
    case '/docker/operations':
      return operations();
    case '/docker/registry':
      return dockerGuide();
    case '/docker/tokens':
      return dockerTokens(ctx, now);
    case '/npm/packages':
      return packages(url);
    case '/npm/organizations':
      return organizations(ctx);
    case '/npm/releases':
      return releases(ctx);
    case '/npm/tokens':
      return npmTokens(ctx, now);
    case '/npm/registry':
      return npmGuide(ctx);
    case '/users':
      return users(ctx);
    case '/workloads':
      return workloads(ctx);
    default:
      return detail(ctx, now);
  }
}

/**
 * Resolve the single encoded resource segment for a detail page.
 */
function detail(ctx: Context, now: number) {
  const { url } = ctx;
  const parts = url.pathname.split('/');
  const base = parts.slice(0, -1).join('/');
  const value = coordinate(parts.at(-1) ?? '');
  if (!value) {
    return Effect.fail(new NotFound());
  }

  switch (base) {
    case '/docker/images':
      return image(ctx, value);
    case '/npm/packages':
      return packageDetail(ctx, value);
    case '/npm/organizations':
      return organization(ctx, value);
    case '/users':
      return profile(ctx, value, now);
    case '/workloads':
      return workload(ctx, value);
    default:
      return Effect.fail(new NotFound());
  }
}

/**
 * Render expected failures as plain text in the same design. Never expose an unknown exception.
 */
async function problem(error: unknown, url: URL) {
  if (Schema.is(Redirect)(error)) {
    return new Response(null, { status: 303, headers: { Location: '/login' } });
  }

  const missing = Schema.is(NotFound)(error);
  let message = 'Please try again later.';
  let status = 500;
  if (missing) {
    message = 'This page or resource could not be found.';
    status = 404;
  } else if (isClientFacing(error)) {
    message = error.message;
    if (!('internal' in error)) {
      status = 400;
    }
  }

  return runDashboard(
    documentResponse(
      {
        title: missing ? 'Page not found' : 'Request failed',
        draw: (h) =>
          h.main
            .class('problem')
            .children(
              h.small.children('Tarlane / ', String(status)),
              h.h1.children(missing ? 'Page not found' : 'Request failed'),
              h.p.attr('role', 'alert').children(message),
              link(h, '/', 'Back to workspace →'),
            ),
      },
      url,
      undefined,
      status,
    ),
  );
}

/**
 * Provider routes are handled separately. Every other operation requires a live user.
 */
const respond = Effect.fn('Dashboard.respond')(function* (
  request: Request,
  url: URL,
): Load<Response> {
  if (!['GET', 'HEAD', 'POST'].includes(request.method)) {
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD, POST' } });
  }

  if (url.pathname.startsWith('//') || url.pathname.startsWith('/api/')) {
    return yield* new NotFound();
  }
  if (url.pathname === '/login') {
    return request.method === 'POST'
      ? new Response(null, { status: 405 })
      : yield* documentResponse(yield* login(url), url);
  }

  const user = yield* requireUserHandler();
  const ctx = { url, user };
  if (request.method === 'POST') {
    return yield* write(request, ctx).pipe(
      Effect.provideService(CurrentUser, CurrentUser.resolved(user)),
    );
  }

  if (url.pathname === '/workloads/helper/tarlane-npm-auth.mjs') {
    return new Response(request.method === 'HEAD' ? null : TARLANE_NPM_AUTH_SCRIPT, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="tarlane-npm-auth.mjs"',
      },
    });
  }

  const name = url.searchParams.get('name');
  if (url.pathname === '/npm/packages' && name) {
    return new Response(null, {
      status: 303,
      headers: { Location: path('/npm/packages', name) },
    });
  }

  const screen = yield* page(ctx).pipe(
    Effect.provideService(CurrentUser, CurrentUser.resolved(user)),
  );
  return yield* documentResponse(screen, url, user);
});

/**
 * Execute the entire authenticated request once, including rendering and form mutations.
 */
export async function dashboard(request: Request, url: URL) {
  try {
    return await runDashboard(respond(request, url));
  } catch (error) {
    if (Schema.is(Redirect)(error) && request.headers.get('X-Dashboard-Form') === '1') {
      return new Response(null, { status: 204, headers: { 'X-Dashboard-Location': '/login' } });
    }

    return problem(error, url);
  }
}
