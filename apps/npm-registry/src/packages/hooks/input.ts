import { Schema } from 'effect';

/**
 * Maximum character length of a hook target package or scope name.
 */
export const MAX_HOOK_NAME_LENGTH = 214;

/**
 * Maximum character length of a webhook destination URL.
 */
export const MAX_HOOK_ENDPOINT_LENGTH = 2048;

/**
 * Maximum character length of a webhook HMAC signing secret.
 */
const MAX_HOOK_SECRET_LENGTH = 256;

/**
 * The body of `npm hook add`: a target type, the target name, the delivery endpoint and the signing
 * secret. Unknown keys are ignored.
 */
export const HookInput = Schema.Struct({
  /**
   * What the hook watches; `owner` is accepted here and refused by the caller.
   */
  type: Schema.Literals(['package', 'scope', 'owner']),

  /**
   * Package or scope name.
   */
  name: Schema.NonEmptyString.check(Schema.isMaxLength(MAX_HOOK_NAME_LENGTH)),

  /**
   * URL deliveries are posted to; checked separately for https and a public host.
   */
  endpoint: Schema.String.check(Schema.isMaxLength(MAX_HOOK_ENDPOINT_LENGTH)),

  /**
   * Secret that signs deliveries.
   */
  secret: Schema.NonEmptyString.check(Schema.isMaxLength(MAX_HOOK_SECRET_LENGTH)),
});

/**
 * The body of `npm hook update`: optional bounded endpoint and secret fields. Unknown keys are
 * ignored, and an empty secret leaves the stored secret unchanged.
 */
export const HookUpdateInput = Schema.Struct({
  /**
   * New delivery URL; checked separately for https and a public host.
   */
  endpoint: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MAX_HOOK_ENDPOINT_LENGTH))),

  /**
   * New signing secret; an empty string keeps the stored value.
   */
  secret: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MAX_HOOK_SECRET_LENGTH))),
});
