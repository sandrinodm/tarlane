import { describe, expect, it } from 'vite-plus/test';

import { payload } from './inputs.ts';

describe('dashboard form payloads', () => {
  it('maps GitHub identity fields and converts the token lifetime to seconds', () => {
    const fields = {
      action: 'createWorkload',
      provider: 'github',
      name: 'CI',
      description: '',
      organization: 'acme',
      repositoryName: 'widget',
      workflowFilename: 'release.yml',
      readTokenTtlMinutes: '45',
    };
    expect(payload(fields.action, fields, new URLSearchParams(fields))).toMatchObject({
      provider: 'github',
      claims: { repository: 'acme/widget', workflow_ref: { file: 'release.yml' } },
      readTokenTtlSeconds: 2700,
    });
  });

  it.each([
    ['the rendered revision', { revision: 'abc' }, 'abc'],
    ['an empty revision when the form has none', {}, ''],
  ])('sends %s with a workload edit', (_name, extra, revision) => {
    const fields = {
      action: 'updateWorkload',
      workloadId: 'wl_1',
      provider: 'github',
      name: 'CI',
      description: '',
      organization: 'acme',
      repositoryName: 'widget',
      readTokenTtlMinutes: '30',
      ...extra,
    };
    expect(payload(fields.action, fields, new URLSearchParams(fields))).toMatchObject({
      workloadId: 'wl_1',
      revision,
    });
  });

  it('preserves repeated Docker actions and parses expiry and catalog access', () => {
    const fields = { action: 'createDockerCredential', expiresInDays: '14', catalog: 'false' };
    const values = new URLSearchParams(fields);
    values.append('actions', 'pull');
    values.append('actions', 'push');
    expect(payload(fields.action, fields, values)).toEqual({
      actions: ['pull', 'push'],
      catalog: false,
      expiresInDays: 14,
    });
  });

  it.each(['createWorkloadGrant', 'updateWorkloadGrant'])(
    'drops write flags for read-only %s',
    (action) => {
      const fields = {
        action,
        permission: 'read',
        allowPublish: 'true',
        allowStage: 'true',
        allowDistTag: 'true',
      };
      expect(payload(action, fields, new URLSearchParams(fields))).toEqual({ permission: 'read' });
    },
  );
});
