import type { View } from 'effect/ui';

import { Effect, Schema } from 'effect';
import { Html, HtmlServer } from 'effect/ui/html';

/**
 * Static HTML views only receive data already authorized for this request.
 */
export type H = Html.H<never>;
/**
 * One renderable fragment of the dashboard.
 */
export type Part = View.Input<never>;
/**
 * View factory invoked inside the Effect HTML renderer.
 */
export type Page = (h: H) => Part;

/**
 * Render inside a request scope. Never send component state or a data bootstrap to the client.
 */
export function renderPage(view: Page) {
  const screen = Html.component({
    name: 'Dashboard',
    model: Schema.Struct({}),
    message: Schema.Never,
  }).make({
    init: () => ({}),
    update: {},
    view: (h) => h.div.class('screen').children(view(h)),
  });
  return Effect.map(
    HtmlServer.renderToHtml(screen, {}, { static: true, includeProps: false }),
    (result) => {
      if (result.failures.length > 0) {
        throw new TypeError('Dashboard rendering failed.');
      }

      return result.html;
    },
  );
}
