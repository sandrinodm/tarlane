import { Effect } from 'effect';

import type { ConfigFileInput } from '../schemas.ts';

import { CliOperatorError } from '../errors.ts';
import { OPTIONAL_FEATURE_SECRET_NAMES } from '../schemas.ts';

/**
 * Optional operator secret env var names not implied by a login provider client ID.
 */
const OPTIONAL_FEATURE_SECRETS: ReadonlySet<string> = new Set(OPTIONAL_FEATURE_SECRET_NAMES);

/**
 * Extracts optional feature secret names from a stage's recorded `requiredSecrets` list.
 */
export function extractOptionalFeatureSecrets(
  requiredSecrets: ReadonlyArray<string>,
  excluded?: ReadonlySet<string>,
): Set<string> {
  const result = new Set<string>();
  for (const name of requiredSecrets) {
    if (OPTIONAL_FEATURE_SECRETS.has(name) && !excluded?.has(name)) {
      result.add(name);
    }
  }

  return result;
}

/**
 * Collects the secrets an edit explicitly retires: those of login providers cleared with `null` and
 * the names in `disabledOptionalSecrets`. A setting that is only omitted retires nothing.
 */
export function collectDisabledSecrets(edits: ConfigFileInput | undefined): Set<string> {
  const disabled = new Set<string>(edits?.disabledOptionalSecrets);
  if (edits?.githubClientId === null) {
    disabled.add('GITHUB_CLIENT_SECRET');
  }

  if (edits?.googleClientId === null) {
    disabled.add('GOOGLE_CLIENT_SECRET');
  }

  if (edits?.oktaClientId === null || edits?.oktaIssuer === null) {
    disabled.add('OKTA_CLIENT_SECRET');
  }

  if (edits?.auth0ClientId === null || edits?.auth0Issuer === null) {
    disabled.add('AUTH0_CLIENT_SECRET');
  }

  return disabled;
}

/**
 * Rejects a configuration file that enables and disables the same optional secret.
 */
export const assertConsistentOptionalSecrets = Effect.fnUntraced(function* (
  configInput: ConfigFileInput | undefined,
): Effect.fn.Return<void, CliOperatorError> {
  const disabled = new Set<string>(configInput?.disabledOptionalSecrets);
  const conflicts = (configInput?.enabledOptionalSecrets ?? []).filter((name) =>
    disabled.has(name),
  );
  if (conflicts.length > 0) {
    return yield* new CliOperatorError({
      reason: 'validation_failed',
      message: `Configuration file both enables and disables optional secret(s): ${conflicts.join(', ')}.`,
      guidance:
        'List each name in either "enabledOptionalSecrets" or "disabledOptionalSecrets", not both.',
    });
  }

  return undefined;
});
