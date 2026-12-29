import { describe, expect, it } from '@effect/vitest';

import { extractPlannedResourceEntries } from './engine-plan.ts';

/**
 * Worker `env` as Alchemy persists it: resolved resource attributes, and secrets without fields.
 */
const PERSISTED_ENV = {
  DB: { databaseId: 'd1-uuid', databaseName: 'registry' },
  BUCKET: { bucketName: 'artifacts' },
  SESSION_SECRET: {},
};

/**
 * Binding rows Alchemy plans for a Worker, with the action it gives the database binding.
 */
function bindingRows(databaseAction: string) {
  return [
    {
      sid: 'BUCKET',
      action: 'noop',
      data: { bindings: [{ type: 'r2_bucket', name: 'BUCKET', bucketName: 'artifacts' }] },
    },
    {
      sid: 'DB',
      action: databaseAction,
      data: { bindings: [{ type: 'd1', name: 'DB', databaseId: 'd1-uuid' }] },
    },
    {
      sid: 'SESSION_SECRET',
      action: 'noop',
      data: { bindings: [{ type: 'secret_text', name: 'SESSION_SECRET' }] },
    },
  ];
}

/**
 * Reads the changed bindings reported for a stack that only holds the `Web` Worker.
 */
function changedWebBindings(
  action: string,
  node: { readonly bindings: ReturnType<typeof bindingRows>; readonly props?: unknown },
) {
  const [entry] = extractPlannedResourceEntries({
    resources: [{ fqn: 'Web', logicalId: 'Web', resourceType: 'Cloudflare.Worker', action }],
    native: {
      resources: { Web: { ...node, action, state: { props: { env: PERSISTED_ENV } } } },
      deletions: {},
    },
  });
  return entry?.changedBindings;
}

describe('critical binding drift in native plan nodes', () => {
  it('accepts an unchanged Worker, whose noop node has no props', () => {
    expect(changedWebBindings('noop', { bindings: bindingRows('noop') })).toBeUndefined();
  });

  it('accepts a code update whose database is still an unresolved reference', () => {
    const props = { env: { ...PERSISTED_ENV, DB: () => undefined } };
    expect(changedWebBindings('update', { bindings: bindingRows('noop'), props })).toBeUndefined();
  });

  it.each(['create', 'update', 'delete'])('reports a database binding %s', (databaseAction) => {
    const props = { env: PERSISTED_ENV };
    expect(changedWebBindings('update', { bindings: bindingRows(databaseAction), props })).toEqual([
      'DB',
    ]);
    expect(changedWebBindings('noop', { bindings: bindingRows(databaseAction) })).toEqual(['DB']);
  });

  it('reports a critical binding that an update drops from the Worker env', () => {
    const { SESSION_SECRET: _dropped, ...env } = PERSISTED_ENV;
    expect(changedWebBindings('update', { bindings: bindingRows('noop'), props: { env } })).toEqual(
      ['SESSION_SECRET'],
    );
  });
});
