import { expect, it } from 'vitest';

import { createDockerRegistryOpenApiDocument } from './export.ts';

it('matches the document the docs site reads', async () => {
  const document = createDockerRegistryOpenApiDocument();
  await expect(`${JSON.stringify(document, null, 2)}\n`).toMatchFileSnapshot(
    '../../reference/docker-registry-api.openapi.json',
  );
});

it('documents the retryable 503 of every write that stores an object', () => {
  const { paths } = createDockerRegistryOpenApiDocument();
  expect(paths['/v2/{name}/blobs/uploads/'].post.responses['503']).toBeDefined();
  expect(paths['/v2/{name}/blobs/uploads/{uuid}'].put.responses['503']).toBeDefined();
  expect(paths['/v2/{name}/manifests/{reference}'].put.responses['503']).toBeDefined();
});
