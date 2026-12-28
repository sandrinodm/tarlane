import { providers } from '@/server/auth/endpoints.ts';
import { dispatch } from '@/server/runtime/http.server.ts';
import { createCspNonce, withSecurityHeaders } from '@/server/security-headers.ts';

import { dashboard } from './dashboard.ts';
import { acceptsOrigin } from './origin.ts';

/**
 * Check the request origin before dispatching to any handler.
 */
async function handle(request: Request) {
  if (!acceptsOrigin(request)) {
    return new Response('Forbidden', { status: 403 });
  }

  const url = new URL(request.url);
  const route = providers.get(url.pathname);
  if (!route) {
    return dashboard(request, url);
  }

  if (route.method !== 'ANY' && request.method !== route.method) {
    return new Response(null, { status: 405, headers: { Allow: route.method } });
  }

  return route.handle(request);
}

export default {
  async fetch(request: Request) {
    const response = await dispatch(request, () => handle(request));
    return withSecurityHeaders(response, createCspNonce());
  },
};
