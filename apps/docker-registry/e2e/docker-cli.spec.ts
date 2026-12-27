import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

import type { LocalRegistry } from './registry.ts';

import { startRegistry } from './registry.ts';
import { run } from './run.ts';

/**
 * What `docker push` prints once the registry stored the manifest.
 */
const PUSHED_PATTERN = /digest: sha256:[0-9a-f]{64}/;

const largeLayerMb = Number(process.env.DOCKER_LARGE_LAYER_MB ?? 0);

describe('Docker CLI', () => {
  let registry: LocalRegistry;
  let directory: string;
  const images: Array<string> = [];

  /**
   * Runs the Docker CLI with a config directory of its own, so the host's logins are not used.
   */
  const docker = (args: Array<string>, stdin = '') =>
    run('docker', ['--config', directory, ...args], { stdin });

  /**
   * Builds an image on busybox and returns its name in the registry.
   */
  const build = async (name: string, instructions: Array<string>) => {
    const image = `${registry.host}/${name}`;
    images.push(image);
    await writeFile(
      join(directory, 'Dockerfile'),
      ['FROM busybox:latest', ...instructions, ''].join('\n'),
    );
    await docker(['build', '-t', image, directory]);
    return image;
  };

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'tarlane-docker-e2e-'));
    registry = await startRegistry();
    // An empty auth entry keeps the CLI from using the host's credential store. A new config
    // directory also hides the plugins in the home directory, where Docker Desktop puts buildx.
    const plugins = join(homedir(), '.docker', 'cli-plugins');
    await writeFile(
      join(directory, 'config.json'),
      JSON.stringify({
        auths: { [registry.host]: {} },
        cliPluginsExtraDirs: existsSync(plugins) ? [plugins] : [],
      }),
    );
    await docker(
      ['login', registry.host, '--username', 'tarlane', '--password-stdin'],
      registry.password,
    );
    return async () => {
      if (images.length > 0) {
        await docker(['image', 'rm', '--force', ...images]);
      }

      await registry.close();
      await rm(directory, { force: true, recursive: true });
    };
  });

  it('pushes, pulls and runs an image', async () => {
    const image = await build('team/cli:basic', [
      'RUN echo tarlane-e2e > /smoke.txt',
      'CMD ["cat", "/smoke.txt"]',
    ]);
    expect(await docker(['push', image])).toMatch(PUSHED_PATTERN);
    await docker(['image', 'rm', image]);
    await docker(['pull', image]);
    expect(await docker(['run', '--rm', image])).toContain('tarlane-e2e');
  });

  // Buildx asks for tokens with an OAuth2 password grant (`POST /v2/token`), not Docker's GET.
  it('inspects an image and pushes an index with buildx', async () => {
    const image = await build('team/buildx:basic', ['CMD ["true"]']);
    await docker(['push', image]);
    await docker(['buildx', 'imagetools', 'create', '--tag', `${image}-index`, image]);
    expect(await docker(['buildx', 'imagetools', 'inspect', `${image}-index`])).toContain(
      `${image}-index`,
    );
  });

  it.runIf(largeLayerMb > 0)(`pushes and pulls a ${largeLayerMb} MB layer`, async () => {
    const image = await build('team/large:basic', [
      `RUN dd if=/dev/urandom of=/large-layer.bin bs=1M count=${largeLayerMb}`,
      'CMD ["true"]',
    ]);
    expect(await docker(['push', image])).toMatch(PUSHED_PATTERN);
    await docker(['image', 'rm', image]);
    await docker(['pull', image]);
    await docker(['run', '--rm', image]);
  });
});
