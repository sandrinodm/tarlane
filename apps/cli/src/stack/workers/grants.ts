import * as Output from 'alchemy/Output';
import { Config } from 'effect';

/**
 * Worker secrets sourced from deployment settings. Generated secrets have separate required
 * bindings because Alchemy supplies a resource output for each of those.
 */
const sharedSecrets = [
  'ANALYTICS_API_TOKEN',
  'TRUSTED_PUBLISHING_GITHUB_TOKEN',
  'TRUSTED_PUBLISHING_GITLAB_TOKEN',
];

/**
 * The Docker Worker never receives third-party credentials.
 */
export const secretGrants = {
  /**
   * Registry signing and upstream integrations.
   */
  npm: [...sharedSecrets, 'NPM_SIGNING_PRIVATE_KEY'],

  /**
   * Dashboard identity providers and upstream integrations.
   */
  web: [
    ...sharedSecrets,
    'GITHUB_CLIENT_SECRET',
    'GOOGLE_CLIENT_SECRET',
    'OKTA_CLIENT_SECRET',
    'AUTH0_CLIENT_SECRET',
  ],

  /**
   * Docker authentication uses D1.
   */
  docker: new Array<string>(),
};

/**
 * Reject a misplaced or plaintext secret before Alchemy provisions a Worker. Inspect only binding
 * names and value types. Never resolve a secret for validation or print the value.
 */
export function checkedBindings<T extends Record<string, unknown>>(
  worker: keyof typeof secretGrants,
  bindings: T,
): T {
  const generated = { web: 'SESSION_SECRET', npm: 'OIDC_REPLAY_HASH_SECRET', docker: undefined }[
    worker
  ];
  if (generated && !Object.hasOwn(bindings, generated)) {
    throw new Error('Missing generated binding ' + worker + '.' + generated);
  }

  for (const [name, value] of Object.entries<unknown>(bindings)) {
    if (name === generated && Output.isOutput(value)) {
      continue;
    }

    const granted = secretGrants[worker].includes(name);
    if (
      granted !== Config.isConfig(value) ||
      (!granted && /(?:_TOKEN|_SECRET|_PRIVATE_KEY)$/u.test(name))
    ) {
      throw new Error('Unexpected secret binding ' + worker + '.' + name);
    }
  }

  return bindings;
}
