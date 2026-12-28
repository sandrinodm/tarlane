import { Effect, Schema } from 'effect';
import { UiSchema } from 'effect/ui';
import { BrowserHost, Html } from 'effect/ui/html';
import { Select } from 'effect/ui/kit';

/**
 * Navigation through the list is local to the kit. Only a pick changes the form value.
 */
const Message = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  Picked: { value: Schema.String },
});

/**
 * A single-value select shared by registry forms. Labels can differ from submitted IDs.
 */
export const RegistrySelect = Html.component({
  name: 'RegistrySelect',
  props: Schema.Struct({
    /**
     * Unique within the page, including repeated grant forms.
     */
    instance: Schema.String,

    /**
     * Submitted field name.
     */
    name: Schema.String,

    /**
     * Accessible name of the trigger.
     */
    label: Schema.String,

    /**
     * Current value, including any selection made before enhancement. Null until the user chooses.
     */
    initialValue: Schema.NullOr(Schema.String),

    /**
     * Trigger text while nothing is selected.
     */
    placeholder: Schema.optional(Schema.String),

    /**
     * Options in keyboard navigation order.
     */
    items: Schema.Array(
      Schema.Struct({
        /**
         * Identifier the server expects in form data.
         */
        value: Schema.String,

        /**
         * Visible text used for typeahead.
         */
        label: Schema.String,
      }),
    ),
  }),
  model: Schema.Struct({
    /**
     * Whether the popup is visible.
     */
    open: Schema.Boolean,

    /**
     * Submitted ID. The required field blocks submission while it is null.
     */
    value: Schema.NullOr(Schema.String),
  }),
  message: Message,
}).make({
  init: ($) => ({ open: false, value: $.props.initialValue }),
  update: {
    RequestedOpen: ($) => $.evolve({ open: true }),
    RequestedClose: ($) => $.evolve({ open: false }),
    Picked: ($, { value }) => $.evolve({ value, open: false }),
  },
  view: (h, model) =>
    Select(h, {
      key: h.props.instance,
      props: {
        ...model,
        name: h.props.name,
        items: Array.from(h.props.items),
        placeholder: h.props.placeholder,
        required: true,
        autoComplete: 'off',
        modal: false,
        alignItemWithTrigger: false,
        sideOffset: 4,
      },
      onEmit: {
        RequestedOpen: () => Message.RequestedOpen(),
        Settled: () => undefined,
        RequestedClose: () => Message.RequestedClose(),
        Picked: ({ value }) =>
          typeof value === 'string' ? Message.Picked({ value }) : Message.RequestedClose(),
      },
      view: (select) =>
        h.div.attr('data-slot', 'select').children(
          select.label(h.div).attr('data-slot', 'select-label').children(h.props.label),
          select
            .trigger(h.button.attr('type', 'button'))
            .attr('data-slot', 'select-trigger')
            .attr(
              'data-permission',
              h.props.name === 'permission' ? (model.value ?? undefined) : undefined,
            )
            .children(
              select.value(h.span).attr('data-slot', 'select-value'),
              select.icon(h.span).attr('data-slot', 'select-icon'),
            ),
          select
            .positioner(h.div)
            .attr('data-slot', 'select-positioner')
            .children(
              select
                .popup(h.div)
                .attr('data-slot', 'select-content')
                .children(
                  select
                    .list(h.div)
                    .attr('data-slot', 'select-list')
                    .children(
                      select.mounted &&
                        h.props.items.map(({ value, label }) =>
                          select
                            .item({ element: h.div.attr('data-slot', 'select-item'), value })
                            .children(
                              select
                                .itemText(h.div)
                                .attr('data-slot', 'select-item-text')
                                .children(label),
                              select.itemIndicator({
                                element: h.span.attr('data-slot', 'select-item-indicator'),
                                value,
                              }),
                            ),
                        ),
                    ),
                ),
            ),
        ),
    }),
});

/**
 * Keep the radio group usable until its replacement has mounted. Each form submits exactly one
 * successful control for this name, even if a chunk fails to load.
 */
export function mountSelect(group: HTMLFieldSetElement, instance: string, signal: AbortSignal) {
  const radios = Array.from(group.querySelectorAll<HTMLInputElement>('input'));
  const { placeholder } = group.dataset;
  const current = radios.find((radio) => radio.checked);
  const name = radios[0]?.name;
  if (name === undefined || (!current && placeholder === undefined)) {
    return;
  }

  const host = document.createElement('div');
  host.className = 'picker';
  const props = {
    instance,
    initialValue: current?.value ?? null,
    placeholder,
    name,
    label: group.querySelector('legend')?.textContent ?? name,
    items: radios.map((radio) => ({
      value: radio.value,
      label: radio.nextElementSibling?.textContent ?? radio.value,
    })),
  };
  Effect.runFork(
    Effect.scoped(
      Effect.gen(function* () {
        yield* BrowserHost.mountEffect(RegistrySelect, props, host, { head: false });
        group.replaceWith(host);
        return yield* Effect.never;
      }),
    ),
    { signal },
  );
}
