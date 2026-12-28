import { describe, expect, it } from 'vite-plus/test';

import { WORKLOAD_NOT_FOUND_MESSAGE, workloadConflictMessage } from './workloads.shared.ts';

describe('workload error messages', () => {
  it('keeps the fixed texts the dashboard shows', () => {
    expect(WORKLOAD_NOT_FOUND_MESSAGE).toBe('Workload was not found.');
  });

  it('writes the conflict message with a machine-readable suffix', () => {
    expect(workloadConflictMessage({ id: 'wl_abc123', name: 'First', enabled: true })).toBe(
      'A workload with this identity already exists: First [wl_abc123|enabled]',
    );
    expect(workloadConflictMessage({ id: 'wl_abc123', name: 'First', enabled: false })).toBe(
      'A workload with this identity already exists: First [wl_abc123|disabled]',
    );
  });
});
