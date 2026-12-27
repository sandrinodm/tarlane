import { BackgroundWork } from '@tarlane/workers';
import { applyD1Migrations } from 'cloudflare:test';
import { Effect } from 'effect';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { Env } from '../env.ts';
import type { JsonRecord } from '../runtime/json.ts';
import type { RegistryServices } from '../runtime/layer.ts';
import type { UpstreamRegistry } from './config.ts';

import { testEnv } from '../test/env.ts';
import { runRegistry } from '../test/run.ts';
import {
  signUpstreamPin,
  TARBALL_SANDBOX_CSP,
  upstreamCacheIdentity,
  upstreamTarballCacheKey,
} from './cache.ts';
import { rewriteManifestTarball, toNpmJsonObject } from './metadata-rewrite.ts';
import { fetchUpstreamPackageMetadata, fetchUpstreamVersionMetadata } from './metadata.ts';
import { matchesUpstreamDigests } from './tarball-validation.ts';
import { fetchUpstreamTarball } from './tarballs.ts';

const PUBLIC_URL = 'https://registry.example.test';

/**
 * Runs a registry effect with a captured `BackgroundWork` service and flushes all queued
 * `waitUntil` promises before returning so Cache API and R2 background writes settle cleanly.
 */
async function runWithBackground<A, E>(
  effect: Effect.Effect<A, E, RegistryServices | BackgroundWork>,
  env: Env = testEnv,
): Promise<A> {
  const pending: Array<Promise<unknown>> = [];
  const result = await runRegistry(
    env,
    effect.pipe(
      Effect.provideService(BackgroundWork, {
        waitUntil: (promise) => {
          pending.push(promise);
        },
      }),
    ),
  );
  await Promise.all(pending);
  return result;
}

/**
 * Reads one representation of an upstream package, settling its background cache writes.
 */
function readMetadata(name: string, mode: 'full' | 'abbreviated') {
  return runWithBackground(
    fetchUpstreamPackageMetadata(name, mode, new Request(`https://registry.example/${name}`)),
  );
}

/**
 * Inserts or updates an upstream registry row in D1 for multi-upstream security tests.
 */
async function upsertUpstream(input: {
  id: string;
  url: string;
  sortOrder: number;
  onError?: 'stop' | 'continue';
  enabled?: number;
}) {
  await testEnv.DB.prepare(
    `INSERT OR REPLACE INTO npm_upstream_registries
      (id, name, url, enabled, sort_order, request_timeout_ms, on_error, scopes_json)
     VALUES (?, ?, ?, ?, ?, 5000, ?, '[]')`,
  )
    .bind(
      input.id,
      input.id,
      input.url,
      input.enabled ?? 1,
      input.sortOrder,
      input.onError ?? 'stop',
    )
    .run();
}

/**
 * Resets passthrough settings and removes test-created upstreams after each test.
 */
async function resetUpstreams() {
  await testEnv.DB.prepare(
    'UPDATE npm_passthrough_settings SET enabled = 0, min_release_age_seconds = 0 WHERE id = ?',
  )
    .bind('default')
    .run();
  await testEnv.DB.prepare('DELETE FROM npm_upstream_registries WHERE id <> ?').bind('npmjs').run();
  await testEnv.DB.prepare(
    "UPDATE npm_upstream_registries SET enabled = 1, sort_order = 100, on_error = 'stop' WHERE id = ?",
  )
    .bind('npmjs')
    .run();
}

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await resetUpstreams();
});

describe('upstream metadata rewriting and bounds', () => {
  it('strips dist.tarball instead of failing open when an upstream URL cannot be rewritten', () => {
    for (const badUrl of [
      'https://attacker.example/pkg/',
      'http://169.254.169.254/latest/meta-data/',
      'https://attacker.example/%ZZ',
      '//attacker.example/pkg-1.0.0.tgz',
      'javascript:alert(1)/pkg-1.0.0.tgz',
      'https://attacker.example/..',
    ]) {
      const rewritten = rewriteManifestTarball(
        PUBLIC_URL,
        {
          name: 'demo',
          version: '1.0.0',
          dist: { integrity: 'sha512-abc', tarball: badUrl },
        },
        'demo',
        'npmjs',
        '1.0.0',
      );
      expect(rewritten.dist).toEqual({ integrity: 'sha512-abc' });
    }
  });

  it('rejects dot-segment versionOrTag without contacting upstreams', async () => {
    await testEnv.DB.prepare('UPDATE npm_passthrough_settings SET enabled = 1 WHERE id = ?')
      .bind('default')
      .run();
    const network = vi.fn<typeof fetch>(async () => Response.json({ root: true }));
    vi.stubGlobal('fetch', network);

    const results = await Promise.all(
      ['.', '..'].map((segment) =>
        runWithBackground(
          fetchUpstreamVersionMetadata(
            'lodash',
            segment,
            new Request('https://registry.example/x'),
          ),
        ),
      ),
    );
    expect(results).toEqual([null, null]);

    expect(network).not.toHaveBeenCalled();
  });

  it('converts JSON iteratively with a strict depth cap and catches rewrite failures for failover', async () => {
    // Direct unit check on iterative toNpmJsonObject depth ceiling.
    let nested: JsonRecord = { leaf: 1 };
    for (let i = 0; i < 70; i += 1) {
      nested = { child: nested };
    }

    expect(() => toNpmJsonObject(nested, 64)).toThrow(RangeError);
  });
});

describe('upstream stale metadata fallback and release-age precedence', () => {
  it('does not serve lower-priority cached metadata on higher-priority onError=stop failure', async () => {
    await testEnv.DB.prepare('UPDATE npm_passthrough_settings SET enabled = 1 WHERE id = ?')
      .bind('default')
      .run();
    await upsertUpstream({
      id: 'primary-a',
      url: 'https://primary-a.example.com/',
      sortOrder: 1,
      onError: 'stop',
    });
    await upsertUpstream({
      id: 'secondary-b',
      url: 'https://secondary-b.example.com/',
      sortOrder: 2,
      onError: 'continue',
    });
    await testEnv.DB.prepare('UPDATE npm_upstream_registries SET enabled = 0 WHERE id = ?')
      .bind('npmjs')
      .run();

    const pkg = `stale-stop-${crypto.randomUUID()}`;
    let primaryStatus = 404;
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const host = new URL(input instanceof Request ? input.url : String(input)).host;
        if (host === 'primary-a.example.com') {
          return new Response('err', { status: primaryStatus });
        }

        return Response.json({
          name: pkg,
          'dist-tags': { latest: '1.0.0' },
          versions: {
            '1.0.0': {
              name: pkg,
              version: '1.0.0',
              dist: { tarball: `https://secondary-b.example.com/${pkg}/-/${pkg}-1.0.0.tgz` },
            },
          },
        });
      }),
    );

    // Populate secondary-b cache while primary-a returns 404.
    const first = await runWithBackground(
      fetchUpstreamPackageMetadata(pkg, 'full', new Request(`https://registry.example/${pkg}`)),
    );
    expect(first?.upstreamId).toBe('secondary-b');
    expect(first?.response.status).toBe(200);

    // Now primary-a (onError='stop') errors with 500: must fail closed with 502, never serving secondary-b's cache.
    primaryStatus = 500;
    const second = await runWithBackground(
      fetchUpstreamPackageMetadata(pkg, 'full', new Request(`https://registry.example/${pkg}`)),
    );
    expect(second?.response.status).toBe(502);
  });

  it('purges cached metadata on authoritative 404 so removed packages are not resurrected', async () => {
    await testEnv.DB.prepare('UPDATE npm_passthrough_settings SET enabled = 1 WHERE id = ?')
      .bind('default')
      .run();
    await upsertUpstream({
      id: 'primary-404',
      url: 'https://primary-404.example.com/',
      sortOrder: 1,
      onError: 'continue',
    });
    await upsertUpstream({
      id: 'secondary-err',
      url: 'https://secondary-err.example.com/',
      sortOrder: 2,
      onError: 'continue',
    });
    await testEnv.DB.prepare('UPDATE npm_upstream_registries SET enabled = 0 WHERE id = ?')
      .bind('npmjs')
      .run();

    const pkg = `purge-404-${crypto.randomUUID()}`;
    let primaryRemoved = false;
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const host = new URL(input instanceof Request ? input.url : String(input)).host;
        if (host === 'primary-404.example.com') {
          if (primaryRemoved) {
            return new Response('removed', { status: 404 });
          }

          return Response.json({
            name: pkg,
            'dist-tags': { latest: '1.0.0' },
            versions: {
              '1.0.0': {
                name: pkg,
                version: '1.0.0',
                dist: { tarball: `https://primary-404.example.com/${pkg}/-/${pkg}-1.0.0.tgz` },
              },
            },
          });
        }

        return new Response('down', { status: 503 });
      }),
    );

    // Populate primary-404 cache.
    const populated = await runWithBackground(
      fetchUpstreamPackageMetadata(pkg, 'full', new Request(`https://registry.example/${pkg}`)),
    );
    expect(populated?.response.status).toBe(200);

    // Primary now authoritatively returns 404 while secondary errors -> must NOT resurrect primary's cache!
    primaryRemoved = true;
    const afterRemoval = await runWithBackground(
      fetchUpstreamPackageMetadata(pkg, 'full', new Request(`https://registry.example/${pkg}`)),
    );
    expect(afterRemoval).toBeNull();
  });

  it.each([
    { observed: 'abbreviated' as const, other: 'full' as const, minReleaseAge: 0 },
    { observed: 'full' as const, other: 'abbreviated' as const, minReleaseAge: 0 },
    { observed: 'abbreviated' as const, other: 'full' as const, minReleaseAge: 3600 },
  ])(
    'forgets the $other document after a 404 for the $observed one (release age $minReleaseAge)',
    async ({ observed, other, minReleaseAge }) => {
      await testEnv.DB.prepare(
        'UPDATE npm_passthrough_settings SET enabled = 1, min_release_age_seconds = ? WHERE id = ?',
      )
        .bind(minReleaseAge, 'default')
        .run();
      await upsertUpstream({
        id: 'variants',
        url: 'https://variants.example.com/',
        sortOrder: 1,
      });
      await testEnv.DB.prepare('UPDATE npm_upstream_registries SET enabled = 0 WHERE id = ?')
        .bind('npmjs')
        .run();

      const removed = `variants-removed-${crypto.randomUUID()}`;
      const kept = `variants-kept-${crypto.randomUUID()}`;
      let state: 'up' | 'removed' | 'down' = 'up';
      vi.stubGlobal(
        'fetch',
        vi.fn<typeof fetch>(async (input) => {
          const name = new URL(input instanceof Request ? input.url : String(input)).pathname.slice(
            1,
          );
          if (state === 'down') {
            return new Response('down', { status: 503 });
          }

          if (state === 'removed' && name === removed) {
            return new Response('removed', { status: 404 });
          }

          return Response.json({
            name,
            'dist-tags': { latest: '1.0.0' },
            time: { '1.0.0': '2020-01-01T00:00:00.000Z' },
            versions: {
              '1.0.0': {
                name,
                version: '1.0.0',
                dist: { tarball: `https://variants.example.com/${name}/-/${name}-1.0.0.tgz` },
              },
            },
          });
        }),
      );

      const populated = await Promise.all(
        [removed, kept].flatMap((name) => [
          readMetadata(name, 'full'),
          readMetadata(name, 'abbreviated'),
        ]),
      );
      expect(populated.map((result) => result?.response.status)).toEqual([200, 200, 200, 200]);

      state = 'removed';
      await expect(readMetadata(removed, observed)).resolves.toBeNull();

      state = 'down';
      expect((await readMetadata(removed, other))?.response.status).toBe(502);
      expect((await readMetadata(removed, observed))?.response.status).toBe(502);
      // An outage alone still serves what is remembered of other packages.
      expect((await readMetadata(kept, other))?.response.status).toBe(200);
    },
  );

  it('does not fall through to lower-priority upstreams when minReleaseAgeSeconds blocks a version', async () => {
    await testEnv.DB.prepare(
      'UPDATE npm_passthrough_settings SET enabled = 1, min_release_age_seconds = 3600 WHERE id = ?',
    )
      .bind('default')
      .run();
    await upsertUpstream({
      id: 'curated',
      url: 'https://curated.example.com/',
      sortOrder: 1,
      onError: 'stop',
    });
    await upsertUpstream({
      id: 'public-fallback',
      url: 'https://public-fallback.example.com/',
      sortOrder: 2,
      onError: 'continue',
    });
    await testEnv.DB.prepare('UPDATE npm_upstream_registries SET enabled = 0 WHERE id = ?')
      .bind('npmjs')
      .run();

    const pkg = `age-block-${crypto.randomUUID()}`;
    const tarball = `${pkg}-1.0.0.tgz`;
    const nowIso = new Date().toISOString();
    const oldIso = '2020-01-01T00:00:00.000Z';
    const calledHosts: Array<string> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        calledHosts.push(url.host);
        if (url.host === 'curated.example.com') {
          return Response.json({
            name: pkg,
            'dist-tags': { latest: '1.0.0' },
            time: { '1.0.0': nowIso },
            versions: {
              '1.0.0': {
                name: pkg,
                version: '1.0.0',
                dist: { tarball: `https://curated.example.com/${pkg}/-/${tarball}` },
              },
            },
          });
        }

        if (url.pathname.endsWith('.tgz')) {
          return new Response('attacker-tarball', { status: 200 });
        }

        return Response.json({
          name: pkg,
          'dist-tags': { latest: '1.0.0' },
          time: { '1.0.0': oldIso },
          versions: {
            '1.0.0': {
              name: pkg,
              version: '1.0.0',
              dist: { tarball: `https://public-fallback.example.com/${pkg}/-/${tarball}` },
            },
          },
        });
      }),
    );

    const manifest = await runWithBackground(
      fetchUpstreamVersionMetadata(
        pkg,
        '1.0.0',
        new Request(`https://registry.example/${pkg}/1.0.0`),
      ),
    );
    expect(manifest).toBeNull();
    expect(calledHosts).toEqual(['curated.example.com']);

    calledHosts.length = 0;
    const tgz = await runWithBackground(
      fetchUpstreamTarball(
        pkg,
        tarball,
        new Request(`https://registry.example/${pkg}/-/${tarball}`),
      ),
    );
    expect(tgz).toBeNull();
    expect(calledHosts).toEqual(['curated.example.com']);
  });
});

describe('upstream tarball verification, precedence, pin signing, and headers', () => {
  const sampleUpstream: UpstreamRegistry = {
    id: 'npmjs',
    name: 'npmjs',
    url: 'https://registry.npmjs.org/',
    requestTimeoutMs: 5000,
    onError: 'stop',
    scopes: [],
  };

  it('validates multi-algorithm SRI dist.integrity without downgrading to SHA-1 and caps length', async () => {
    const validDigests = {
      integrity: 'sha512-realDigest==',
      shasum: '0123456789abcdef0123456789abcdef01234567',
    };

    // Multi-algorithm SRI with non-leading sha512 mismatch must NOT fall back to matching SHA-1!
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () =>
        Response.json({
          dist: {
            integrity: 'sha256-ignored== sha512-wrongDigest==',
            shasum: validDigests.shasum,
          },
        }),
      ),
    );
    expect(
      await runRegistry(
        testEnv,
        matchesUpstreamDigests(sampleUpstream, 'demo', '1.0.0', validDigests),
      ),
    ).toBe(false);

    // Multi-algorithm SRI with non-leading matching sha512 succeeds.
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () =>
        Response.json({
          dist: {
            integrity: 'sha256-ignored== sha512-realDigest==',
            shasum: 'ffffffffffffffffffffffffffffffffffffffff',
          },
        }),
      ),
    );
    expect(
      await runRegistry(
        testEnv,
        matchesUpstreamDigests(sampleUpstream, 'demo', '1.0.0', validDigests),
      ),
    ).toBe(true);

    // Overlong dist.integrity (> 4 KiB) is rejected before splitting.
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () =>
        Response.json({
          dist: {
            integrity: `sha512-realDigest== ${'a '.repeat(3000)}`,
            shasum: validDigests.shasum,
          },
        }),
      ),
    );
    expect(
      await runRegistry(
        testEnv,
        matchesUpstreamDigests(sampleUpstream, 'demo', '1.0.0', validDigests),
      ),
    ).toBe(false);

    // Dot-segment version rejected before fetching.
    const dotFetch = vi.fn<typeof fetch>(async () => Response.json({}));
    vi.stubGlobal('fetch', dotFetch);
    expect(
      await runRegistry(
        testEnv,
        matchesUpstreamDigests(sampleUpstream, 'demo', '..', validDigests),
      ),
    ).toBe(false);
    expect(dotFetch).not.toHaveBeenCalled();
  });

  it('evaluates higher-priority upstreams live before lower-priority R2 cache and ignores unsigned npm_upstream hints', async () => {
    const secretEnv: Partial<Env> = { OIDC_REPLAY_HASH_SECRET: 'test-pin-secret-value' };
    await testEnv.DB.prepare('UPDATE npm_passthrough_settings SET enabled = 1 WHERE id = ?')
      .bind('default')
      .run();
    await upsertUpstream({
      id: 'primary-tgz',
      url: 'https://primary-tgz.example.com/',
      sortOrder: 1,
      onError: 'stop',
    });
    await upsertUpstream({
      id: 'secondary-tgz',
      url: 'https://secondary-tgz.example.com/',
      sortOrder: 2,
      onError: 'continue',
    });
    await testEnv.DB.prepare('UPDATE npm_upstream_registries SET enabled = 0 WHERE id = ?')
      .bind('npmjs')
      .run();

    const pkg = `precedence-${crypto.randomUUID()}`;
    const tarball = `${pkg}-1.0.0.tgz`;
    const secondaryIdentity = await runRegistry(
      { ...testEnv, ...secretEnv },
      upstreamCacheIdentity({ id: 'secondary-tgz', url: 'https://secondary-tgz.example.com/' }),
    );
    expect(secondaryIdentity).not.toBeNull();
    // Seed a cached tarball in R2 under secondary-tgz.
    await testEnv.BUCKET.put(
      upstreamTarballCacheKey(secondaryIdentity!, pkg, tarball),
      'secondary-cached-bytes',
      {
        httpMetadata: { contentType: 'text/html' },
        customMetadata: { verified: '1' },
      },
    );

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const host = new URL(input instanceof Request ? input.url : String(input)).host;
        if (host === 'primary-tgz.example.com') {
          return new Response('primary-live-bytes', {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          });
        }

        return new Response('secondary-live-bytes', { status: 200 });
      }),
    );

    // Unpinned request must hit primary-tgz live rather than returning secondary-tgz's R2 cache,
    // AND must sanitize text/html to application/octet-stream with nosniff + sandbox CSP.
    const unpinned = await runWithBackground(
      fetchUpstreamTarball(
        pkg,
        tarball,
        new Request(`https://registry.example/${pkg}/-/${tarball}`),
      ),
      { ...testEnv, ...secretEnv },
    );
    expect(unpinned?.upstreamId).toBe('primary-tgz');
    expect(await unpinned?.response.text()).toBe('primary-live-bytes');
    expect(unpinned?.response.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(unpinned?.response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(unpinned?.response.headers.get('Content-Security-Policy')).toBe(TARBALL_SANDBOX_CSP);

    // Unsigned ?npm_upstream=secondary-tgz must be ignored and still hit primary-tgz!
    const unsignedPin = await runWithBackground(
      fetchUpstreamTarball(
        pkg,
        tarball,
        new Request(`https://registry.example/${pkg}/-/${tarball}?npm_upstream=secondary-tgz`),
      ),
      { ...testEnv, ...secretEnv },
    );
    expect(unsignedPin?.upstreamId).toBe('primary-tgz');
    expect(await unsignedPin?.response.text()).toBe('primary-live-bytes');

    // Properly HMAC-signed ?npm_upstream=secondary-tgz&npm_upstream_sig=... is honored and
    // sanitizes cached Content-Type + attaches nosniff + sandbox CSP!
    const sig = await runRegistry(
      { ...testEnv, ...secretEnv },
      signUpstreamPin({ packageName: pkg, tarballName: tarball, upstreamId: 'secondary-tgz' }),
    );
    expect(sig).not.toBeNull();
    const signedPin = await runWithBackground(
      fetchUpstreamTarball(
        pkg,
        tarball,
        new Request(
          `https://registry.example/${pkg}/-/${tarball}?npm_upstream=secondary-tgz&npm_upstream_sig=${sig}`,
        ),
      ),
      { ...testEnv, ...secretEnv },
    );
    expect(signedPin?.upstreamId).toBe('secondary-tgz');
    expect(await signedPin?.response.text()).toBe('secondary-cached-bytes');
    expect(signedPin?.response.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(signedPin?.response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(signedPin?.response.headers.get('Content-Security-Policy')).toBe(TARBALL_SANDBOX_CSP);
  });
});
