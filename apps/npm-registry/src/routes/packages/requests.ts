import { Schema } from 'effect';

/**
 * Settings a package access request can carry.
 */
export const PackageAccessFields = {
  /**
   * Desired package access level. `restricted` is npm's older spelling of `private`; callers map
   * it.
   */
  access: Schema.optionalKey(Schema.Literals(['public', 'private', 'restricted'])),

  /**
   * Sent by `npm access set mfa=publish|automation`: only trusted publishing sessions may publish.
   */
  publish_requires_tfa: Schema.optionalKey(Schema.Boolean),

  /**
   * Sent by `npm access set mfa=automation`: automation tokens may still publish while 2FA is
   * required.
   */
  automation_token_overrides_tfa: Schema.optionalKey(Schema.Boolean),
};

/**
 * Body of `POST /-/package/{name}/access`, as `npm access set` sends it.
 *
 * At least one of the three settings must be present; unknown keys are ignored.
 */
export const PackageAccessRequest = Schema.Struct(PackageAccessFields).check(
  Schema.makeFilter(
    (body) =>
      body.access !== undefined ||
      body.publish_requires_tfa !== undefined ||
      body.automation_token_overrides_tfa !== undefined,
  ),
);

/**
 * A decoded package access request.
 */
export type PackageAccessRequest = typeof PackageAccessRequest.Type;
