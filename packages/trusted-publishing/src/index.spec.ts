import { describe, expect, it } from 'vite-plus/test';

import { getProviderAdapter, providerAdapters } from './index.ts';

describe('OIDC provider registry', () => {
  it('exposes GitHub, GitLab, and CircleCI adapters by id', () => {
    expect(providerAdapters.map((adapter) => adapter.id)).toEqual(['github', 'gitlab', 'circleci']);
    for (const adapter of providerAdapters) {
      expect(getProviderAdapter(adapter.id)).toBe(adapter);
    }
  });

  it('fails closed for unknown provider ids', () => {
    expect(getProviderAdapter('unknown')).toBeNull();
    expect(getProviderAdapter(undefined)).toBeNull();
  });
});
