import { describe, expect, it } from 'vitest';

import { dockerHeaders } from './headers.ts';

describe('dockerHeaders', () => {
  it('adds the Docker Distribution version header while preserving caller headers', () => {
    const headers = dockerHeaders({
      Location: '/v2/team/api/blobs/uploads/upload-1',
    });
    expect(headers.get('Docker-Distribution-Api-Version')).toBe('registry/2.0');
    expect(headers.get('Location')).toBe('/v2/team/api/blobs/uploads/upload-1');
  });
});
