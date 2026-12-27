import { describe, expect, it } from 'vitest';

import {
  matchBlobPath,
  matchManifestPath,
  matchReferrersPath,
  matchTagsPath,
} from '../routes/path.ts';
import { requiredScopeForRequest, routeDescriptors } from './request-scopes.ts';

describe('Docker request scopes', () => {
  it('resolves manifest routes whose tag is a route marker name', () => {
    // A tag named after another route family must still map to the manifest
    // handler's repository, or the scope check would be skipped.
    for (const tag of ['blobs', 'tags', 'referrers', 'manifests']) {
      expect(routeDescriptors(`/v2/victim/private/manifests/${tag}`)).toEqual([
        { repository: 'victim/private', kind: 'manifest' },
      ]);
    }
  });

  it('reads route markers positionally', () => {
    expect(routeDescriptors('/v2/team/manifests/manifests/manifests')).toEqual([
      { repository: 'team/manifests', kind: 'manifest' },
    ]);
    expect(matchManifestPath('/v2/team/x/manifests/manifests')).toEqual({
      repository: 'team/x',
      reference: 'manifests',
    });
    expect(matchBlobPath(`/v2/team/blobs/blobs/sha256:${'a'.repeat(64)}`)?.repository).toBe(
      'team/blobs',
    );
    expect(matchTagsPath('/v2/team/tags/tags/list')?.repository).toBe('team/tags');
    expect(
      matchReferrersPath(`/v2/team/referrers/referrers/sha256:${'a'.repeat(64)}`)?.repository,
    ).toBe('team/referrers');
    expect(matchBlobPath('/v2/team/blobs/uploads')).toBeNull();
  });

  it('accepts any referrers digest segment and reports it as null when malformed', () => {
    expect(matchReferrersPath('/v2/team/api/referrers/not-a-digest')).toEqual({
      repository: 'team/api',
      digest: null,
    });
    expect(routeDescriptors('/v2/team/api/referrers/not-a-digest')).toEqual([
      { repository: 'team/api', kind: 'referrers' },
    ]);
  });

  it('keeps the mount source scope advisory', () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    const params = new URLSearchParams({ mount: digest, from: 'team/source' });
    const { required, challenge } = requiredScopeForRequest(
      'POST',
      '/v2/team/dest/blobs/uploads/',
      params,
    );
    expect(required.map((scope) => scope.scope)).toEqual(['repository:team/dest:pull,push']);
    expect(challenge.map((scope) => scope.scope)).toEqual([
      'repository:team/dest:pull,push',
      'repository:team/source:pull',
    ]);
    expect(requiredScopeForRequest('POST', '/v2/team/dest/blobs/uploads/')).toMatchObject({
      required: [expect.anything()],
      challenge: [expect.anything()],
    });
  });

  it('resolves every handler a path matches', () => {
    expect(routeDescriptors(`/v2/team/api/blobs/sha256:${'a'.repeat(64)}`)).toEqual([
      { repository: 'team/api', kind: 'blob' },
    ]);
    expect(routeDescriptors('/v2/team/api/blobs/uploads/abc')).toEqual([
      { repository: 'team/api', kind: 'upload' },
    ]);
    expect(routeDescriptors('/v2/team/api/tags/list')).toEqual([
      { repository: 'team/api', kind: 'tags' },
    ]);
    expect(routeDescriptors('/v2/_catalog')).toEqual([]);
  });
});
