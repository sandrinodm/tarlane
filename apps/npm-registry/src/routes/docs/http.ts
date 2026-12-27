import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerResponse } from 'effect/http';

import { respond } from '../../api/respond.ts';
import { noStoreCacheHeaders } from '../../http/cache.ts';
import { jsonResponse } from '../../http/responses.ts';
import { createRegistryOpenApiDocument } from '../../openapi/export.ts';
import { RegistryConfig } from '../../runtime/config.ts';

/**
 * Exact pinned CDN URL for the Scalar API Reference standalone viewer.
 */
const SCALAR_SCRIPT_URL =
  'https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.88.0/dist/browser/standalone.min.js';

/**
 * Verified SHA-384 Subresource Integrity digest for {@link SCALAR_SCRIPT_URL}.
 */
const SCALAR_SCRIPT_INTEGRITY =
  'sha384-EqxZbpc6fWzLoOtNJjm24j61zNQ6Rx5036TDFn84mI+ScgpUOYBghjuYMGddOviy';

/**
 * Strict Content-Security-Policy for `/-/docs`: permits only the pinned, SRI-verified Scalar bundle
 * (with no inline executable scripts) and same-origin API/OpenAPI requests.
 */
const DOCS_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  `script-src ${SCALAR_SCRIPT_URL} '${SCALAR_SCRIPT_INTEGRITY}'`,
  "style-src 'unsafe-inline' https://cdn.jsdelivr.net",
  'font-src https://cdn.jsdelivr.net data:',
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join('; ');

/**
 * Scalar API reference page for the registry.
 *
 * It loads a pinned, SRI-verified Scalar bundle from jsDelivr and points it at `/-/openapi.json`,
 * so the Worker does not bundle the viewer (about 5 MB) and executes no inline scripts.
 */
const docsPage = `<!doctype html>
<html>
  <head>
    <title>Scalar API Reference</title>
    <meta charset="utf-8" />
    <meta
      name="viewport"
      content="width=device-width, initial-scale=1" />
  </head>
  <body>
    <script
      id="api-reference"
      type="application/json"
      data-url="/-/openapi.json"
      data-configuration='{"theme":"saturn"}'></script>
    <script
      src="${SCALAR_SCRIPT_URL}"
      integrity="${SCALAR_SCRIPT_INTEGRITY}"
      crossorigin="anonymous"></script>
  </body>
</html>`;

/**
 * The OpenAPI document of the API with this deployment's public URL as its server, so local and
 * deployed Workers document themselves correctly.
 */
const openApiDocument = Effect.gen(function* () {
  const { publicUrl } = yield* RegistryConfig;
  // Without a public URL, clients resolve paths against the address they loaded the document from.
  return jsonResponse(createRegistryOpenApiDocument(publicUrl === '' ? '/' : publicUrl), {
    headers: noStoreCacheHeaders({ 'Content-Type': 'application/json' }),
  });
});

/**
 * `GET /-/openapi.json` and `GET /-/docs`. They are plain router routes, not API endpoints, so they
 * stay out of the document they serve. The registry-wide auth gate covers them like every other
 * path.
 */
export const DocsRoutes = Layer.mergeAll(
  HttpRouter.add('GET', '/-/openapi.json', respond(openApiDocument)),
  HttpRouter.add(
    'GET',
    '/-/docs',
    Effect.succeed(
      HttpServerResponse.raw(docsPage, {
        contentType: 'text/html; charset=UTF-8',
        headers: {
          'Cache-Control': 'no-store',
          'Content-Security-Policy': DOCS_CONTENT_SECURITY_POLICY,
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        },
      }),
    ),
  ),
);
