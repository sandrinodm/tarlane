import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';

import { isMetadataUpdateDocument } from '../packages/management/index.ts';
import { testEnv } from '../test/env.ts';
import { seedToken } from '../test/npm-fixtures.ts';
import { fetchWithRegistryAuthDisabled } from '../test/registry-auth.ts';

/**
 * Pins how the numeric query parameters of the change feed, hook list and staged list are read, and
 * what counts as a packument update document.
 */
const fetchPath = (path: string, headers: Record<string, string>) =>
  fetchWithRegistryAuthDisabled(testEnv, path, { headers });

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

describe('query parameters', () => {
  it('reads change feed since and limit as plain digits', async () => {
    const token = await seedToken('query-changes');
    const headers = { Authorization: `Bearer ${token}` };
    const status = async (query: string) => (await fetchPath(`/_changes${query}`, headers)).status;
    expect(await status('')).toBe(200);
    expect(await status('?since=')).toBe(200);
    expect(await status('?since=0')).toBe(200);
    expect(await status('?since=007')).toBe(200);
    expect(await status('?since=now')).toBe(200);
    const badSinceValues = ['abc', '-1', '1.5', '%205', '5%20', '1e2', '0x10', '+5'];
    const badSinceStatuses = await Promise.all(
      badSinceValues.map(async (bad) => ({ bad, status: await status(`?since=${bad}`) })),
    );
    expect(badSinceStatuses).toEqual(badSinceValues.map((bad) => ({ bad, status: 400 })));

    expect(await status('?limit=1')).toBe(200);
    expect(await status('?limit=1000')).toBe(200);
    const badLimitValues = ['0', '1001', 'abc', '-1', '1.5', ''];
    const badLimitStatuses = await Promise.all(
      badLimitValues.map(async (bad) => ({ bad, status: await status(`?limit=${bad}`) })),
    );
    expect(badLimitStatuses).toEqual(
      badLimitValues.map((bad) => ({ bad, status: bad === '' ? 200 : 400 })),
    );

    const body = async (query: string) => (await fetchPath(`/-/all/since${query}`, headers)).status;
    expect(await body('')).toBe(400);
    expect(await body('?startkey=')).toBe(400);
    expect(await body('?startkey=0')).toBe(200);
    expect(await body('?startkey=1700000000000')).toBe(200);
    expect(await body('?startkey=abc')).toBe(400);
    expect(await body('?startkey=-1')).toBe(400);

    // Numbers too large to be exact are refused instead of being rounded.
    const largest = String(Number.MAX_SAFE_INTEGER);
    const tooLarge = '9'.repeat(16);
    expect(await status(`?since=${largest}`)).toBe(200);
    expect(await status(`?since=${tooLarge}`)).toBe(400);
    expect(await status(`?since=${'9'.repeat(309)}`)).toBe(400);
    expect(await body(`?startkey=${tooLarge}`)).toBe(400);
  });

  it('reads hook list limit and offset as digits, clamped, with defaults for anything else', async () => {
    const token = await seedToken(`query-hooks-${crypto.randomUUID()}`);
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const createdStatuses = await Promise.all(
      [0, 1, 2].map(async (index) => {
        const created = await fetchWithRegistryAuthDisabled(testEnv, '/-/npm/v1/hooks/hook', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            type: 'package',
            name: `query-hook-pkg-${index}-${crypto.randomUUID()}`,
            endpoint: `https://hooks.example.com/${index}`,
            secret: 's',
          }),
        });
        return created.status;
      }),
    );
    expect(createdStatuses).toEqual([200, 200, 200]);

    const count = async (query: string) => {
      const response = await fetchPath(`/-/npm/v1/hooks${query}`, headers);
      return (await response.json<{ objects: Array<unknown> }>()).objects.length;
    };
    expect(await count('')).toBe(3);
    expect(await count('?limit=2')).toBe(2);
    expect(await count('?limit=0')).toBe(1);
    expect(await count('?limit=500')).toBe(3);
    expect(await count('?limit=abc')).toBe(3);
    expect(await count('?limit=-1')).toBe(3);
    expect(await count('?limit=2.5')).toBe(3);
    expect(await count('?limit=2&offset=1')).toBe(2);
    expect(await count('?offset=2')).toBe(1);
    expect(await count('?offset=abc')).toBe(3);
    expect(await count('?offset=-1')).toBe(3);
  });

  it('reads staged list page and perPage as up to six digits, with defaults for anything else', async () => {
    const token = await seedToken('query-stage');
    const headers = { Authorization: `Bearer ${token}` };
    const page = async (query: string) => {
      const response = await fetchPath(`/-/stage${query}`, headers);
      expect(response.status).toBe(200);
      const body = await response.json<{ page: number; perPage: number }>();
      return [body.page, body.perPage];
    };
    expect(await page('')).toEqual([0, 20]);
    expect(await page('?page=3&perPage=5')).toEqual([3, 5]);
    expect(await page('?page=007&perPage=010')).toEqual([7, 10]);
    expect(await page('?page=abc&perPage=abc')).toEqual([0, 20]);
    expect(await page('?page=-1&perPage=1.5')).toEqual([0, 20]);
    expect(await page('?page=1234567&perPage=')).toEqual([0, 20]);
    expect(await page('?page=999999')).toEqual([999_999, 20]);
    expect(await page('?perPage=0')).toEqual([0, 1]);
    expect(await page('?perPage=100000')).toEqual([0, 100]);
  });
});

describe('isMetadataUpdateDocument', () => {
  it.each([
    [{}, true],
    [{ name: 'x', versions: {} }, true],
    [{ _attachments: {} }, true],
    [{ _attachments: undefined }, true],
    [{ _attachments: { 'a.tgz': { data: 'x' } } }, false],
    [{ _attachments: null }, false],
    [{ _attachments: 'x' }, false],
    [{ _attachments: [] }, false],
    [[], false],
    [[{}], false],
    [null, false],
    [undefined, false],
    ['x', false],
    [1, false],
    [true, false],
  ])('%j -> %s', (document, expected) => {
    expect(isMetadataUpdateDocument(document)).toBe(expected);
  });
});
