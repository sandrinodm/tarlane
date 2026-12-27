import { describe, expect, it } from 'vitest';

import { dockerError } from './errors.ts';

describe('dockerError', () => {
  it('returns a Docker Distribution error envelope and version header', async () => {
    const response = dockerError(404, 'BLOB_UNKNOWN', 'blob unknown to registry', {
      digest: 'sha256:abc',
    });
    expect(response.status).toBe(404);
    expect(response.headers.get('Docker-Distribution-Api-Version')).toBe('registry/2.0');
    expect(response.headers.get('Content-Type')).toContain('application/json');
    await expect(response.json()).resolves.toEqual({
      errors: [
        {
          code: 'BLOB_UNKNOWN',
          message: 'blob unknown to registry',
          detail: {
            digest: 'sha256:abc',
          },
        },
      ],
    });
  });
});
