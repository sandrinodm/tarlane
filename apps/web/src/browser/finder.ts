import { Effect, Schema } from 'effect';
import { UiSchema } from 'effect/ui';
import { BrowserHost, Html } from 'effect/ui/html';

import type { Dispatch } from './shell.ts';

/**
 * Only previously authorized destinations supplied by the rendered navigation are searchable.
 */
const Destination = Schema.Struct({
  /**
   * Section and page title in the dashboard.
   */
  label: Schema.String,

  /**
   * Link rendered by the Worker.
   */
  href: Schema.String,
});

/**
 * Editing the search box is the only persistent interaction in the dialog.
 */
const Message = UiSchema.TaggedEnum({ Searched: { value: Schema.String } });

/**
 * Keep the list in navigation order and allow words from both the section and page title.
 */
export const PageFinder = Html.component({
  name: 'PageFinder',
  props: Schema.Struct({
    /**
     * Destinations visible to this viewer.
     */
    links: Schema.Array(Destination),
  }),
  model: Schema.Struct({
    /**
     * Retained when the user closes and reopens the dialog.
     */
    query: Schema.String,
  }),
  message: Message,
}).make({
  init: () => ({ query: '' }),
  update: { Searched: ($, { value }) => $.evolve({ query: value }) },
  view: (h, { query }) => {
    const words = query.trim().toLowerCase().split(/\s+/u);
    const matches = h.props.links.filter(({ label }) =>
      words.every((word) => label.toLowerCase().includes(word)),
    );
    return h.div.children(
      h.input
        .attrs({ type: 'search', 'aria-label': 'Find a page', placeholder: 'Find a page…' })
        .value(query)
        .on('input', ({ value }) => Message.Searched({ value })),
      h.nav
        .attr('aria-label', 'Matching pages')
        .children(
          matches.map(({ label, href }) =>
            h.a.class('text-link').attr('href', href).children(label),
          ),
        ),
      h.small.attr('role', 'status').children(matches.length === 0 ? 'No matching pages' : ''),
    );
  },
});

/**
 * Preserve native dialog focus management and real links. Mount into a detached host so an
 * interrupted load cannot erase the server navigation.
 */
export function mountFinder(dialog: HTMLDialogElement, signal: AbortSignal, send: Dispatch) {
  const list = dialog.querySelector('nav');
  if (!list) {
    return;
  }

  const links = Array.from(list.querySelectorAll('a'), (a) => ({
    label: a.textContent,
    href: a.pathname + a.search,
  }));
  const host = document.createElement('div');
  Effect.runFork(
    Effect.scoped(
      Effect.gen(function* () {
        yield* BrowserHost.mountEffect(PageFinder, { links }, host, { head: false });
        list.replaceWith(host);
        send({ _tag: 'FinderReady', dialog });

        return yield* Effect.never;
      }),
    ),
    { signal },
  );
}
