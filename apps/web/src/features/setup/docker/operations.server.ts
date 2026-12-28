import { WebConfig } from '@/server/runtime/config.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { ResponseHeaders } from '@/server/runtime/request.server.ts';
import { Effect, Option } from 'effect';

import type { DockerRegistryGuideConfig } from './model.ts';

/**
 * Matches the trailing slashes a registry URL may end with.
 */
const TRAILING_SLASHES_PATTERN = /\/+$/;

/**
 * Matches the `https://registry.` host prefix of the npm registry URL, which the Docker registry
 * replaces with `https://docker.`.
 */
const NPM_REGISTRY_HOST_PATTERN = /^https?:\/\/registry\./;

/**
 * Returns Docker registry configuration for dashboard setup instructions.
 */
export const getDockerRegistryGuideConfigHandler = Effect.fn(
  'dockerRegistry.getDockerRegistryGuideConfigHandler',
)(function* () {
  yield* (yield* CurrentUser).required;
  yield* (yield* ResponseHeaders).set('cache-control', 'no-store');

  return dockerRegistryUrl(yield* WebConfig);
});

/**
 * Docker registry URL for the setup guide: the configured Docker origin, or one derived from the
 * npm registry origin.
 */
function dockerRegistryUrl(config: WebConfig['Service']): DockerRegistryGuideConfig {
  const dockerUrl = Option.getOrUndefined(config.dockerRegistryPublicUrl);
  if (dockerUrl !== undefined) {
    return {
      registryUrl: dockerUrl.replace(TRAILING_SLASHES_PATTERN, ''),
      isRegistryUrlConfigured: true,
    };
  }

  const npmUrl = Option.getOrElse(config.npmRegistryPublicUrl, () => '');
  return {
    registryUrl:
      npmUrl.length > 0
        ? npmUrl
            .replace(NPM_REGISTRY_HOST_PATTERN, (prefix) => prefix.replace('registry.', 'docker.'))
            .replace(TRAILING_SLASHES_PATTERN, '')
        : '',
    isRegistryUrlConfigured: false,
  };
}
