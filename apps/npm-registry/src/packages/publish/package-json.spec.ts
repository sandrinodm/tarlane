import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';

import { testEnv } from '../../test/env.ts';
import {
  buildTarball,
  get,
  publishDocument,
  put,
  seedToken,
  withTarball,
} from '../../test/npm-fixtures.ts';

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

/**
 * Publishes a tarball with the given files as version `1.0.0` of a new package.
 */
async function publishFiles(files: (packageName: string) => Record<string, string>) {
  const token = await seedToken(`package-json-${crypto.randomUUID()}`);
  const packageName = `package-json-${crypto.randomUUID()}`;
  const response = await put(
    token,
    packageName,
    withTarball(publishDocument(packageName, '1.0.0'), await buildTarball(files(packageName))),
  );
  return { token, packageName, response };
}

describe('package.json in the published tarball', () => {
  it.each([
    ['another name', () => ({ name: 'other', version: '1.0.0' })],
    ['another version', (name: string) => ({ name, version: '1.0.1' })],
    ['no version', (name: string) => ({ name })],
    ['a version that is not a string', (name: string) => ({ name, version: 1 })],
  ])('refuses %s', async (_label, packageJson) => {
    const { response } = await publishFiles((name) => ({
      'package.json': JSON.stringify(packageJson(name)),
    }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: 'E_PACKAGE_NAME_MISMATCH' });
  });

  it.each([
    ['a tarball without one', { 'index.js': '1' }],
    ['one that is not JSON', { 'package.json': '{' }],
    ['one that is not an object', { 'package.json': '[]' }],
    ['one above 1 MiB', { 'package.json': `{"padding":"${'x'.repeat(1024 * 1024)}"}` }],
  ])('refuses %s', async (_label, files) => {
    const { response } = await publishFiles(() => files);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: 'E_ATTACHMENT_INVALID' });
  });

  it('accepts a version npm normalizes, such as v1.0.0', async () => {
    const { response } = await publishFiles((name) => ({
      'package.json': JSON.stringify({ name, version: 'v1.0.0' }),
    }));
    expect(response.status).toBe(200);
  });

  it('reports install scripts the publish document leaves out', async () => {
    const { token, packageName, response } = await publishFiles((name) => ({
      'package.json': JSON.stringify({
        name,
        version: '1.0.0',
        scripts: { postinstall: 'node setup.js' },
      }),
    }));
    expect(response.status).toBe(200);
    const packument = await (
      await get(token, `/${packageName}`, { Accept: 'application/vnd.npm.install-v1+json' })
    ).json<{ versions: Record<string, { hasInstallScript?: boolean }> }>();
    expect(packument.versions['1.0.0']?.hasInstallScript).toBe(true);
  });
});

describe('deprecated in a published manifest', () => {
  it('is dropped, so that npm undeprecate is not needed for a new version', async () => {
    const token = await seedToken(`deprecated-${crypto.randomUUID()}`);
    const packageName = `deprecated-${crypto.randomUUID()}`;
    const document = publishDocument(packageName, '1.0.0');
    const manifest = document.versions['1.0.0'];
    if (manifest === undefined) {
      throw new Error('expected a manifest');
    }

    manifest.deprecated = 'copied from an older version';
    expect((await put(token, packageName, document)).status).toBe(200);
    const packument = await (
      await get(token, `/${packageName}`)
    ).json<{ versions: Record<string, { deprecated?: string }> }>();
    expect(packument.versions['1.0.0']).toBeDefined();
    expect(packument.versions['1.0.0']).not.toHaveProperty('deprecated');
  });
});
