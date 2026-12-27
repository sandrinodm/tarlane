import { applyD1Migrations } from 'cloudflare:test';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../env.ts';

import { testEnv } from '../../test/env.ts';
import { fetchApi } from '../../test/fetch-api.ts';
import { headers, publishDocument, put, seedToken } from '../../test/npm-fixtures.ts';

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('download routes', () => {
  it.each([
    ['/downloads/point/last-week/pkg%25zz', 404],
    ['/downloads/point/last-week%25zz/left-pad', 400],
    ['/downloads/range/last-week/%25zz', 404],
    ['/downloads/point/constructor/left-pad', 400],
    ['/downloads/point/2026-01-01:2026-01-02:bad/left-pad', 400],
  ])('answers the malformed request %s with %i instead of a server error', async (path, status) => {
    const response = await fetchAnonymous(analyticsEnv, path);
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toMatchObject({ statusCode: status });
  });

  const analyticsEnv: Partial<Env> = {
    CLOUDFLARE_ACCOUNT_ID: 'account-1',
    ANALYTICS_API_TOKEN: 'analytics-token',
  };

  it('returns npm-shaped point and range counts from Analytics Engine', async () => {
    const admin = await seedToken('downloads-routes');
    const packageName = `downloads-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    const analytics = vi.fn<typeof fetch>(async (input, init) => {
      const body = await new Request(input, init).text();
      expect(body).toContain(`index1 = '${packageName}'`);
      return Response.json({
        data: [
          { day: '2026-01-01 00:00:00', downloads: '3' },
          { day: '2026-01-03 00:00:00', downloads: 4 },
        ],
      });
    });
    vi.stubGlobal('fetch', analytics);

    const point = await fetchWith(
      analyticsEnv,
      `/downloads/point/2026-01-01:2026-01-03/${packageName}`,
      admin,
    );
    const range = await fetchWith(
      analyticsEnv,
      `/downloads/range/2026-01-01:2026-01-03/${packageName}`,
      admin,
    );

    await expect(point.json()).resolves.toEqual({
      downloads: 7,
      start: '2026-01-01',
      end: '2026-01-03',
      package: packageName,
    });
    await expect(range.json()).resolves.toEqual({
      start: '2026-01-01',
      end: '2026-01-03',
      package: packageName,
      downloads: [
        { day: '2026-01-01', downloads: 3 },
        { day: '2026-01-02', downloads: 0 },
        { day: '2026-01-03', downloads: 4 },
      ],
    });
    expect(analytics.mock.calls[0]?.[0]).toBe(
      'https://api.cloudflare.com/client/v4/accounts/account-1/analytics_engine/sql',
    );
  });

  it('answers bulk queries per package, with null for unreadable or missing ones', async () => {
    const admin = await seedToken('downloads-bulk');
    const open = `bulk-open-${crypto.randomUUID()}`;
    const hidden = `bulk-hidden-${crypto.randomUUID()}`;
    const missing = `bulk-missing-${crypto.randomUUID()}`;
    await put(admin, open, publishDocument(open, '1.0.0'));
    await put(admin, hidden, { ...publishDocument(hidden, '1.0.0'), access: 'restricted' });
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () =>
        Response.json({ data: [{ day: '2026-01-01 00:00:00', downloads: 5 }] }),
      ),
    );

    const response = await fetchAnonymous(
      analyticsEnv,
      `/downloads/point/2026-01-01/${open},${hidden},${missing}`,
    );
    const range = await fetchAnonymous(
      analyticsEnv,
      `/downloads/range/2026-01-01/${open},${hidden}`,
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      [open]: { downloads: 5, start: '2026-01-01', end: '2026-01-01', package: open },
      [hidden]: null,
      [missing]: null,
    });
    await expect(range.json()).resolves.toEqual({
      [open]: {
        start: '2026-01-01',
        end: '2026-01-01',
        package: open,
        downloads: [{ day: '2026-01-01', downloads: 5 }],
      },
      [hidden]: null,
    });
  });

  it('rejects oversized, scoped, and aggregate queries', async () => {
    const names = Array.from({ length: 129 }, (_, index) => `pkg-${index}`).join(',');
    const tooMany = await fetchAnonymous(analyticsEnv, `/downloads/point/last-week/${names}`);
    const scoped = await fetchAnonymous(analyticsEnv, '/downloads/point/last-week/a,@scope%2Fb');
    const scopedPath = await fetchAnonymous(analyticsEnv, '/downloads/point/last-week/a,@scope/b');
    const aggregate = await fetchAnonymous(analyticsEnv, '/downloads/point/last-week');
    const aggregateRange = await fetchAnonymous(analyticsEnv, '/downloads/range/last-week');

    expect(tooMany.status).toBe(400);
    expect(scoped.status).toBe(400);
    expect(scopedPath.status).toBe(400);
    expect(aggregate.status).toBe(400);
    await expect(aggregate.json()).resolves.toMatchObject({
      reason: expect.stringContaining('registry-wide'),
    });
    expect(aggregateRange.status).toBe(400);
  });

  it('reports unconfigured statistics and invalid periods', async () => {
    const admin = await seedToken('downloads-unconfigured');
    const packageName = `downloads-off-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));

    const unconfigured = await fetchWith({}, `/downloads/point/last-week/${packageName}`, admin);
    const invalid = await fetchWith(analyticsEnv, `/downloads/point/forever/${packageName}`, admin);

    expect(unconfigured.status).toBe(501);
    expect(invalid.status).toBe(400);
  });

  it('answers 502 when Analytics Engine fails, errors, or returns an unreadable body', async () => {
    const admin = await seedToken('downloads-failing');
    const packageName = `downloads-bad-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    const path = `/downloads/point/2026-01-01/${packageName}`;

    const stubs = [
      () => Promise.resolve(new Response('nope', { status: 500 })),
      () => Promise.reject(new TypeError('network down')),
      () => Promise.resolve(new Response('<html>')),
    ];
    let chain = Promise.resolve();
    for (const stub of stubs) {
      chain = chain.then(async () => {
        vi.stubGlobal('fetch', stub);
        const response = await fetchWith(analyticsEnv, path, admin);
        expect(response.status).toBe(502);
        await expect(response.json()).resolves.toMatchObject({ code: 'E_DOWNLOADS_UNAVAILABLE' });
        return undefined;
      });
    }

    await chain;
  });

  it('returns identical 404 hide-mode responses for unreadable private and missing single packages', async () => {
    const admin = await seedToken('downloads-hide');
    const hidden = `downloads-private-${crypto.randomUUID()}`;
    const missing = `downloads-missing-${crypto.randomUUID()}`;
    await put(admin, hidden, { ...publishDocument(hidden, '1.0.0'), access: 'restricted' });
    const analytics = vi.fn<typeof fetch>(async () => Response.json({ data: [] }));
    vi.stubGlobal('fetch', analytics);

    const hiddenPoint = await fetchAnonymous(analyticsEnv, `/downloads/point/last-week/${hidden}`);
    const missingPoint = await fetchAnonymous(
      analyticsEnv,
      `/downloads/point/last-week/${missing}`,
    );
    const missingRange = await fetchAnonymous(
      analyticsEnv,
      `/downloads/range/last-week/${missing}`,
    );

    expect(hiddenPoint.status).toBe(404);
    expect(missingPoint.status).toBe(404);
    expect(missingRange.status).toBe(404);
    await expect(missingPoint.json()).resolves.toEqual(await hiddenPoint.json());
    expect(analytics).not.toHaveBeenCalled();

    // Reveal mode still reports 'package not found' for missing packages.
    const revealed = await fetchAnonymous(
      { ...analyticsEnv, PRIVATE_NOT_FOUND_MODE: 'reveal' },
      `/downloads/point/last-week/${missing}`,
    );
    expect(revealed.status).toBe(404);
    await expect(revealed.json()).resolves.toMatchObject({ reason: 'package not found' });
  });
});

/**
 * Fetches through the app with env overrides and registry auth disabled.
 */
function fetchWith(overrides: Partial<Env>, path: string, token: string): Promise<Response> {
  return fetchApi(
    {
      ...testEnv,
      REGISTRY_REQUIRE_AUTH: 'false',
      ...overrides,
    },
    new Request(`http://localhost${path}`, { headers: headers(token) }),
  );
}

/**
 * Fetches anonymously through the app with env overrides and registry auth disabled.
 */
function fetchAnonymous(overrides: Partial<Env>, path: string): Promise<Response> {
  return fetchApi(
    {
      ...testEnv,
      REGISTRY_REQUIRE_AUTH: 'false',
      ...overrides,
    },
    new Request(`http://localhost${path}`),
  );
}
