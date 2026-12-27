import { describe, expect, it } from 'vitest';

import { parseRequireAuth } from '../runtime/config.ts';
import {
  bearerChallenge,
  grantsCoverRepository,
  shouldAllowAnonymousDockerRequest,
} from './challenge.ts';

describe('Docker auth challenge helpers', () => {
  it('builds Docker bearer challenges with service and scope', () => {
    expect(
      bearerChallenge(
        {
          publicUrl: 'https://docker.example.test',
          service: 'docker.example.test',
        },
        'repository:team/api:pull',
      ),
    ).toBe(
      'Bearer realm="https://docker.example.test/v2/token",service="docker.example.test",scope="repository:team/api:pull"',
    );
  });

  it('defaults auth on unless explicitly disabled', () => {
    expect(parseRequireAuth(undefined)).toBe(true);
    expect(parseRequireAuth('true')).toBe(true);
    expect(parseRequireAuth('false')).toBe(false);
    expect(parseRequireAuth('0')).toBe(false);
    expect(parseRequireAuth('off')).toBe(false);
  });

  it('limits public mode to anonymous pull surfaces', () => {
    expect(shouldAllowAnonymousDockerRequest('GET', '/v2/team/api/manifests/latest')).toBe(true);
    expect(
      shouldAllowAnonymousDockerRequest('HEAD', `/v2/team/api/blobs/sha256:${'a'.repeat(64)}`),
    ).toBe(true);
    expect(shouldAllowAnonymousDockerRequest('GET', '/v2/team/api/tags/list')).toBe(true);
    expect(shouldAllowAnonymousDockerRequest('POST', '/v2/team/api/blobs/uploads/')).toBe(false);
    expect(shouldAllowAnonymousDockerRequest('PUT', '/v2/team/api/manifests/latest')).toBe(false);
    expect(shouldAllowAnonymousDockerRequest('DELETE', '/v2/team/api/manifests/latest')).toBe(
      false,
    );
    expect(shouldAllowAnonymousDockerRequest('GET', '/v2/_catalog')).toBe(false);
    expect(shouldAllowAnonymousDockerRequest('GET', '/v2/')).toBe(false);
  });

  it('covers only multi-segment repositories with a namespace grant', () => {
    const grants = [{ repositoryName: null, namespace: 'team' }];
    expect(grantsCoverRepository(grants, 'team')).toBe(false);
    expect(grantsCoverRepository(grants, 'teamx/a')).toBe(false);
    expect(grantsCoverRepository(grants, 'team/a')).toBe(true);
    expect(grantsCoverRepository(grants, 'team/a/b')).toBe(true);
    expect(grantsCoverRepository([{ repositoryName: 'team', namespace: null }], 'team')).toBe(true);
  });
});
