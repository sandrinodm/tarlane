/**
 * Docker Credential Env.
 */
const dockerCredentialEnv = 'TARLANE_DOCKER_PASSWORD';

/**
 * Matches the `http://` or `https://` prefix, which Docker commands do not accept.
 */
const REGISTRY_SCHEME_PATTERN = /^https?:\/\//;

/**
 * Create Docker Registry Client Config.
 */
export function createDockerRegistryClientConfig(registryUrl: string, image = 'team/api:latest') {
  const host = registryUrl.replace(REGISTRY_SCHEME_PATTERN, '');
  return {
    registryUrl,
    host,
    authTokenCommand: `export ${dockerCredentialEnv}="dck_..."`,
    verificationCommands:
      `docker login ${host} --username tarlane --password-stdin ` +
      `< <(printf '%s' "$${dockerCredentialEnv}")\n` +
      `docker pull ${host}/${image}`,
    loginCommand:
      `echo "$${dockerCredentialEnv}" | ` +
      `docker login ${host} --username tarlane --password-stdin`,
    pullCommand: `docker pull ${host}/${image}`,
    tagCommand: `docker tag ${image} ${host}/${image}`,
    pushCommand: `docker tag ${image} ${host}/${image}\ndocker push ${host}/${image}`,
    pushImageCommand: `docker push ${host}/${image}`,
    inspectCommand: `docker buildx imagetools inspect ${host}/${image}`,
    logoutCommand: `docker logout ${host}`,
  };
}
