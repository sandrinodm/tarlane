import { Effect, Schema } from 'effect';

import { ManifestInvalid, parseManifestPayload } from './manifests.ts';

export { ManifestInvalid };

/**
 * Whether a defect is a manifest rejection rather than a parser bug.
 */
const isManifestInvalid = Schema.is(ManifestInvalid);

/**
 * Parses a manifest payload, failing with {@link ManifestInvalid} instead of throwing. Any other
 * throw is a parser bug and becomes a defect.
 */
export const decodeManifestPayload = Effect.fnUntraced(function* (
  mediaType: string,
  bytes: Uint8Array,
) {
  // `Effect.sync` turns a throw into a defect. Rejections are recovered below, and anything else
  // stays a defect.
  return yield* Effect.sync(() => parseManifestPayload(mediaType, bytes)).pipe(
    Effect.catchDefect((defect) =>
      isManifestInvalid(defect) ? Effect.fail(defect) : Effect.die(defect),
    ),
  );
});
