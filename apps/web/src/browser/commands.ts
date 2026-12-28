import { Effect, Schema } from 'effect';
import { Command } from 'effect/ui';

import type { Dispatch } from './shell.ts';

/**
 * Sends an already validated Docker reference to every example on the setup page.
 */
export class ApplyImage extends Command.Service<ApplyImage>()('@tarlane/web/ApplyImage', {
  args: { image: Schema.String },
}) {
  /**
   * Use a per-mount dispatcher so tests and live pages share the command implementation.
   */
  static layer(send: Dispatch) {
    return ApplyImage.toLayer(({ image }) =>
      Effect.sync(() => send({ _tag: 'SelectedImage', image })),
    );
  }
}
