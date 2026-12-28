import type { Action } from '@/app/mutations.ts';
import type { CurrentUser } from '@/features/login/model.ts';
import type { WebServices } from '@/server/runtime/layer.server.ts';
import type { HandlerError } from '@/server/runtime/thrown.server.ts';
import type { Effect } from 'effect';
import type { View } from 'effect/ui';

import type { H, Page } from './document.ts';

/**
 * A bound, request-local view.
 */
export type Screen = {
  /**
   * Browser tab and main heading.
   */
  title: string;

  /**
   * Authorized page content.
   */
  draw: Page;
};
/**
 * User and URL resolved for this request.
 */
export type Context = {
  /**
   * Current request URL, including view selectors.
   */
  url: URL;

  /**
   * Signed-in viewer whose permissions apply to this screen.
   */
  user: CurrentUser;
};
/**
 * A value or optional view accepted by the HTML helpers.
 */
export type Cell = View.Content<never> | string | null | false | undefined;
/**
 * Scalar input names and their wire values.
 */
export type Fields = Record<string, string>;
/**
 * Option value or a value paired with a display label.
 */
export type Choice = string | readonly [string, string];

/**
 * URL-safe detail coordinate shared by navigation and tables.
 */
export function path(base: string, key: string) {
  return base + '/' + encodeURIComponent(key);
}

/**
 * Preserve the active resource when switching tabs or cursors.
 */
export function query(url: URL, changes: Fields) {
  const next = new URL(url);
  for (const [key, value] of Object.entries(changes)) {
    if (value) {
      next.searchParams.set(key, value);
    } else {
      next.searchParams.delete(key);
    }
  }

  return next.pathname + next.search;
}

/**
 * Render a date with its exact instant available on hover.
 */
export function date(h: H, seconds: number | null | undefined) {
  if (!seconds) {
    return h.span.class('muted').children('Never');
  }

  const stamp = new Date(seconds * 1000).toISOString();
  return h.time
    .attrs({ datetime: stamp, title: stamp })
    .children(stamp.slice(0, 10), ' ', stamp.slice(11, 16));
}

/**
 * Binary display units for storage and transfers.
 */
export function bytes(size: number) {
  const index = Math.max(0, Math.min(4, Math.floor(Math.log(Math.max(1, size)) / Math.log(1024))));
  return (
    (size / 1024 ** index).toLocaleString('en-US', { maximumFractionDigits: 1 }) +
    ' ' +
    (['B', 'KiB', 'MiB', 'GiB', 'TiB'][index] ?? 'B')
  );
}

/**
 * A size cell that keeps the exact byte count so tables sort across units.
 */
export function byteCell(h: H, count: number) {
  return h.data.attr('value', String(count)).children(bytes(count));
}

/**
 * Plain links work with reload, open in new tab and browser history.
 */
export function link(h: H, to: string, label: string, style = 'text-link') {
  return h.a.class(style).attr('href', to).children(label);
}

/**
 * Human-readable status paired with a small indicator.
 */
export function state(h: H, value: string) {
  const live = [
    'active',
    'public',
    'success',
    'succeeded',
    'enabled',
    'completed',
    'published',
  ].includes(value);
  let tone = live ? 'live' : '';
  if (['failed', 'revoked', 'expired', 'disabled', 'archived', 'deleted'].includes(value)) {
    tone = 'off';
  }

  return h.span.class('state', tone).children(value);
}

/**
 * Horizontal section break.
 */
export function section(h: H, title: string, ...body: Array<Cell>) {
  return h.section.class('section').children(h.h2.children(title), ...body);
}

/**
 * Return to the first panel for stale or invalid tab links.
 */
export function selectedTab(url: URL, keys: ReadonlyArray<string>) {
  return keys.find((key) => key === url.searchParams.get('tab')) ?? keys[0];
}

/**
 * Section switcher with server-selected deep links. A page cursor belongs to the list that issued
 * it, so every tab opens at its newest entries.
 */
export function tabs(h: H, url: URL, keys: ReadonlyArray<string>) {
  const current = selectedTab(url, keys);
  return h.nav
    .class('tabs')
    .attr('aria-label', 'View')
    .children(
      keys.map((key) =>
        h.a
          .attrs({
            href: query(url, { tab: key, before: '', time: '' }),
            'aria-current': current === key ? 'page' : 'false',
          })
          .children(key),
      ),
    );
}

/**
 * A searchable, sortable, progressively paginated native table.
 */
export function rows(
  h: H,
  label: string,
  head: ReadonlyArray<string>,
  { body, empty = 'No entries yet.' }: { body: ReadonlyArray<ReadonlyArray<Cell>>; empty?: string },
) {
  if (!body.length) {
    return h.p.class('empty').children(empty);
  }

  return h.div.class('grid').children(
    h.div.class('toolbar').children(
      !['packages', 'repositories'].includes(label) &&
        h.input.attrs({
          type: 'search',
          placeholder: 'Filter ' + label + '…',
          'aria-label': 'Filter ' + label,
        }),
      h.output.children(String(body.length), ' ', label),
    ),
    h.div
      .class('scroll')
      .children(
        h.table
          .attr('aria-label', label)
          .children(
            h.thead.children(
              h.tr.children(
                head.map((item, i) =>
                  h.th
                    .attr('scope', 'col')
                    .children(
                      item === 'Actions'
                        ? item
                        : h.button.attrs({ type: 'button', 'data-sort': String(i) }).children(item),
                    ),
                ),
              ),
            ),
            h.tbody.children(
              body.map((row) =>
                h.tr.children(
                  row.map((cell, i) => h.td.attr('data-label', head[i] ?? '').children(cell)),
                ),
              ),
            ),
          ),
      ),
    h.div
      .class('pages')
      .children(
        h.button.attrs({ type: 'button', 'data-step': '-1' }).children('← Previous'),
        h.span,
        h.button.attrs({ type: 'button', 'data-step': '1' }).children('Next →'),
      ),
  );
}

/**
 * Display arbitrary text as text only.
 */
export function code(h: H, text: string, template = false) {
  return h.div
    .class('code')
    .children(
      h.pre.children(h.code.attrs(template ? { 'data-command': text } : {}).children(text)),
      h.button
        .attrs({ type: 'button', 'data-copy': '', 'aria-label': 'Copy to clipboard' })
        .children('Copy'),
    );
}

/**
 * Render a set of named metrics or properties without card containers.
 */
export function facts(h: H, values: Record<string, Cell>) {
  return h.dl
    .class('facts')
    .children(
      Object.entries(values).map(([name, value]) =>
        h.div.children(h.dt.children(name), h.dd.children(value ?? '—')),
      ),
    );
}

/**
 * One form field.
 */
export function field(
  h: H,
  key: string,
  label: string,
  {
    value = '',
    type = 'text',
    required = true,
    hint,
    placeholder,
    min,
    max,
  }: {
    value?: string | undefined;
    type?: string;
    required?: boolean;
    hint?: string;
    placeholder?: string;
    min?: string;
    max?: string;
  } = {},
) {
  return h.label.children(
    label,
    h.input.attrs({
      name: key,
      type,
      value,
      placeholder,
      min,
      max,
      required: required ? '' : undefined,
      autocomplete: 'off',
    }),
    hint && h.small.children(hint),
  );
}

/**
 * Labeled selection with a stable submitted value. The first option is the default unless a
 * placeholder is given, which leaves the required choice to the user.
 */
export function pick(
  h: H,
  key: string,
  label: string,
  {
    choices,
    value,
    placeholder,
  }: {
    choices: ReadonlyArray<Choice>;
    value?: string | undefined;
    placeholder?: string | undefined;
  },
) {
  const options = choices.map((choice) =>
    typeof choice === 'string' ? ([choice, choice] as const) : choice,
  );
  const initial =
    options.find(([id]) => id === value) ?? (placeholder === undefined ? options[0] : undefined);
  return h.fieldset.attrs({ 'data-picker': '', 'data-placeholder': placeholder }).children(
    h.legend.children(label),
    options.map((option) =>
      h.label.children(
        h.input
          .attrs({ type: 'radio', name: key, value: option[0], required: '' })
          .checked(option === initial),
        h.span.children(option[1]),
      ),
    ),
  );
}

/**
 * Checkbox names may repeat for permissions.
 */
export function toggle(
  h: H,
  key: string,
  label: string,
  {
    checked = false,
    value = 'true',
    required = false,
  }: { checked?: boolean; value?: string; required?: boolean } = {},
) {
  return h.label
    .class('toggle')
    .children(
      h.input
        .attrs({ type: 'checkbox', name: key, value, required: required ? '' : undefined })
        .checked(checked),
      h.span.attrs({ 'data-slot': 'checkbox-indicator', 'aria-hidden': 'true' }),
      h.span.children(label),
    );
}

/**
 * Mutations always POST to the current resource and require a server-recognised action.
 */
export function form(
  h: H,
  action: Action,
  title: string,
  {
    values,
    controls = [],
    danger = false,
  }: { values: Fields; controls?: Array<Cell>; danger?: boolean },
) {
  return h.form
    .class('edit', danger && 'danger')
    .attrs({ method: 'post', 'data-action': action })
    .children(
      h.input.attrs({ type: 'hidden', name: 'action', value: action }),
      Object.entries(values).map(([key, value]) =>
        h.input.attrs({ type: 'hidden', name: key, value }),
      ),
      ...controls,
      danger &&
        toggle(h, 'confirm', 'Confirm ' + title.toLowerCase(), { value: action, required: true }),
      h.output.attr('role', 'alert'),
      h.button.class('primary').attr('type', 'submit').children(title),
    );
}

/**
 * Disclosure for secondary options and infrequent writes.
 */
export function fold(h: H, title: string, ...parts: Array<Cell>) {
  return h.details.children(h.summary.children(title), h.div.class('inside').children(...parts));
}

/**
 * A dashboard workflow runs with request services and fails through the shared HTTP boundary.
 */
export type Load<A> = Effect.fn.Return<A, HandlerError, WebServices>;

/**
 * The stacked rules of the monogram repeat in the activity plot.
 */
export function wordmark(h: H) {
  return h.a
    .class('brand')
    .attrs({ href: '/', 'aria-label': 'Tarlane overview' })
    .children(h.span.class('mark').attr('aria-hidden', 'true').children(h.i, h.i, h.i), 'Tarlane');
}
