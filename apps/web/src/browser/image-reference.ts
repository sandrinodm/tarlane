import { parseReference, parseRepositoryName } from '@tarlane/oci';
import { Effect, Layer, Schema } from 'effect';
import { UiSchema } from 'effect/ui';
import { BrowserHost, Html } from 'effect/ui/html';

import type { Dispatch } from './shell.ts';

import { ApplyImage } from './commands.ts';

/**
 * Both edits and submissions are local. Only a validated image can reach the shell examples.
 */
const Message = UiSchema.TaggedEnum({
  UpdatedImage: { value: Schema.String },
  SubmittedImage: {},
});

/**
 * A local name and explicit tag, with no registry credentials or shell syntax.
 */
function validImage(input: string): boolean {
  const colon = input.lastIndexOf(':');
  return (
    colon > 0 &&
    parseRepositoryName(input.slice(0, colon)) !== null &&
    parseReference(input.slice(colon + 1))?.type === 'tag'
  );
}

/**
 * Edits the example used in all Docker commands. An invalid edit leaves the previous commands
 * intact.
 */
export const ImageReference = Html.component({
  name: 'ImageReference',
  props: Schema.Struct({
    /**
     * Local image used in the initial commands.
     */
    initialImage: Schema.String,
  }),
  model: Schema.Struct({
    /**
     * Unsubmitted local reference.
     */
    draft: Schema.String,

    /**
     * Whether the last submission failed validation.
     */
    error: Schema.Boolean,

    /**
     * Whether the current draft matches an accepted submission.
     */
    applied: Schema.Boolean,
  }),
  message: Message,
}).make({
  init: ($) => ({ draft: $.props.initialImage, error: false, applied: false }),
  update: {
    UpdatedImage: ($, { value }) => $.evolve({ draft: value, error: false, applied: false }),
    SubmittedImage: ($) => {
      const image = $.model.draft.trim();
      return validImage(image)
        ? $.evolve({ draft: image, error: false, applied: true }).run(ApplyImage.make({ image }))
        : $.evolve({ error: true, applied: false });
    },
  },
  view: (h, model) =>
    h.form.on('submit', Message.SubmittedImage()).children(
      h.label.attr('for', 'local-image').children('Local image and tag'),
      h.div.children(
        h.input
          .attrs({
            id: 'local-image',
            spellcheck: 'false',
            autocomplete: 'off',
            'aria-invalid': model.error ? 'true' : 'false',
            'aria-describedby': 'image-help',
          })
          .value(model.draft)
          .on('input', ({ value }) => Message.UpdatedImage({ value })),
        h.button.attr('type', 'submit').children('Update commands'),
      ),
      h.p
        .attrs({ id: 'image-help', role: 'status' })
        .class(model.error && 'error')
        .children(
          model.error
            ? 'Enter a lowercase repository and a tag, such as team/api:latest.'
            : imageHint(model.draft, model.applied),
        ),
    ),
});

/**
 * The host owns only this element. Navigation or unmount interrupts the browser layer.
 */
export function mountImageReference(
  element: HTMLElement,
  initialImage: string,
  send: Dispatch,
  signal: AbortSignal,
) {
  const layer = BrowserHost.mount(ImageReference, { initialImage }, element, {
    head: false,
  });
  Effect.runFork(Layer.launch(layer.pipe(Layer.provide(ApplyImage.layer(send)))), { signal });
}

/**
 * Announces the image used after a successful change.
 */
function imageHint(draft: string, applied: boolean): string {
  return applied ? `Commands updated for ${draft}.` : 'Use your own image in the examples below.';
}
