import type { Schema } from 'effect';

import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';

import { testEnv } from '../../test/env.ts';
import { fetchWithRegistryAuthDisabled } from '../../test/registry-auth.ts';

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

/**
 * Searches with the given raw query string and returns status and JSON body.
 */
async function search(query: string): Promise<{ status: number; body: Schema.JsonObject }> {
  const response = await fetchWithRegistryAuthDisabled(testEnv, `/-/v1/search?${query}`);
  return { status: response.status, body: await response.json<Schema.JsonObject>() };
}

describe('search query validation', () => {
  it.each([
    'size=0',
    'size=-1',
    'size=1.5',
    'size=abc',
    'size=',
    'size=1e3',
    'size=%2B5',
    'size=0x10',
    'size=%205',
  ])('rejects %s with the size message', async (query) => {
    const { status, body } = await search(`text=x&${query}`);
    expect(status).toBe(400);
    expect(body).toMatchObject({
      error: 'size must be a positive integer',
      reason: 'size must be a positive integer',
      type: 'search_invalid',
      statusCode: 400,
      code: 'E_SEARCH_INVALID',
    });
  });

  it.each(['from=1001', 'from=-1', 'from=abc', 'from=', 'from=1.5', 'from=99999999999999999999'])(
    'rejects %s with the from message',
    async (query) => {
      const { status, body } = await search(`text=x&${query}`);
      expect(status).toBe(400);
      expect(body).toMatchObject({
        error: 'from must be an integer between 0 and 1000',
        reason: 'from must be an integer between 0 and 1000',
        type: 'search_invalid',
        statusCode: 400,
        code: 'E_SEARCH_INVALID',
      });
    },
  );

  it('checks size before from when both are invalid', async () => {
    const { body } = await search('text=x&size=0&from=5000');
    expect(body.reason).toBe('size must be a positive integer');
  });

  it.each([
    'size=1',
    'size=250',
    'size=251',
    'size=100000',
    'from=0',
    'from=1000',
    'from=0001',
    '',
  ])('accepts %j', async (query) => {
    const { status } = await search(`text=x&${query}`);
    expect(status).toBe(200);
  });
});
