import { testLogger } from '@tarlane/logger/testing';
import { describe, expect, it } from 'vitest';

import { createApp } from './app.ts';

describe('GET /v2/', () => {
  it('returns the Docker Distribution API version header', async () => {
    const response = await createApp().request('/v2/');
    expect(response.status).toBe(200);
    expect(response.headers.get('Docker-Distribution-Api-Version')).toBe('registry/2.0');
    expect(response.headers.get('Content-Type')).toContain('application/json');
    await expect(response.json()).resolves.toEqual({});
  });
});

describe('Docker registry unmatched requests', () => {
  it('returns UNSUPPORTED for unhandled methods on registry resources', async () => {
    const response = await createApp().request('/v2/team/api/tags/list', { method: 'POST' });
    expect(response.status).toBe(405);
    await expect(response.json()).resolves.toMatchObject({ errors: [{ code: 'UNSUPPORTED' }] });
  });

  it.each(['/v2/Team/API/tags/list', `/v2/${'a'.repeat(256)}/manifests/latest`])(
    'returns NAME_INVALID for invalid repository names in %s',
    async (path) => {
      const response = await createApp().request(path);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ errors: [{ code: 'NAME_INVALID' }] });
    },
  );

  it('returns NOT_FOUND for unknown paths', async () => {
    const response = await createApp().request('/v2/team/api/unknown');
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ errors: [{ code: 'NOT_FOUND' }] });
  });
});

describe('Docker registry app errors', () => {
  it('logs unhandled errors through the structured logger', async () => {
    const { layer, records } = testLogger('@tarlane/docker-registry');
    const app = createApp({
      loggerLayer: layer,
      routes: [
        (_method, path) => {
          if (path === '/boom') {
            throw new Error('boom');
          }

          return null;
        },
      ],
    });
    const response = await app.request('/boom', {
      headers: { 'CF-Connecting-IP': '198.51.100.8', 'User-Agent': 'docker-test' },
    });
    expect(response.status).toBe(500);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      service: '@tarlane/docker-registry',
      level: 'ERROR',
      message: 'docker registry request failed',
      annotations: {
        event: 'docker.registry.request.failed',
        ipAddress: '198.51.100.8',
        method: 'GET',
        path: '/boom',
        userAgent: 'docker-test',
      },
      error: { name: 'Error', message: 'boom' },
    });
  });
});
