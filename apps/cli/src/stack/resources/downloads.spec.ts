import { describe, expect, it } from '@effect/vitest';

import { npmDownloadsDatasetName } from './downloads.ts';

describe('npm analytics dataset names', () => {
  it('isolates stages even when their readable labels collide', () => {
    const stages = [
      'dev',
      'prod',
      'pr-1',
      'pr_1',
      'PR-1',
      'preview/'.repeat(20),
      'preview_'.repeat(20),
    ];
    const names = stages.map(npmDownloadsDatasetName);
    expect(new Set(names).size).toBe(stages.length);
    expect(npmDownloadsDatasetName('prod')).toBe(names[1]);
    for (const name of names) {
      expect(name).toMatch(/^[a-z][a-z0-9_]+$/);
      expect(name.length).toBeLessThanOrEqual(64);
    }
  });
});
