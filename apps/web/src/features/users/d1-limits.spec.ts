import type { RegistryManagementFixture } from '@/test/test-utils.ts';

import { runTest } from '@/test/runtime.ts';
import { createRegistryManagementFixture, seedRegistryUser, seedRows } from '@/test/test-utils.ts';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { getUserManagementHandler } from './operations.server.ts';

describe('user management under the D1 bound parameter limit', () => {
  let fixture: RegistryManagementFixture;

  beforeEach(async () => {
    fixture = createRegistryManagementFixture();
    await seedRegistryUser(fixture.db, { role: 'admin' });
  });

  afterEach(() => fixture.close());

  it.each([100, 101, 250])('lists %i user-owned tokens with their grants', async (count) => {
    const ids = Array.from(
      { length: count },
      (_, index) => `tok_${String(index).padStart(4, '0')}`,
    );
    await seedRows(
      fixture.db,
      'npm_tokens',
      ids.map((id, index) => ({
        id,
        name: id,
        tokenPrefix: `p${index}`,
        tokenHash: `hash-${index}`,
        tokenMask: 'npm_***',
        ownerUserId: 'operator-a',
        kind: 'automation' as const,
        createdAt: 1000 + index,
        updatedAt: 1000 + index,
      })),
    );
    await seedRows(
      fixture.db,
      'npm_token_scopes',
      ids.map((tokenId) => ({
        tokenId,
        entity: 'package',
        action: 'read',
        target: '*',
        createdAt: 100,
      })),
    );

    const snapshot = await runTest(getUserManagementHandler(), {
      db: fixture.db,
      user: { id: 'operator-a', email: 'operator@example.com', displayName: null, role: 'admin' },
    });
    const tokens = snapshot.users[0]?.tokens ?? [];
    expect(tokens).toHaveLength(count);
    expect(tokens.every((token) => token.grants.length === 1)).toBe(true);
  });
});
