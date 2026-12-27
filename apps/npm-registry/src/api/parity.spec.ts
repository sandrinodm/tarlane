import type { JsonObject, JsonValue } from '@tarlane/npm';

import { applyD1Migrations } from 'cloudflare:test';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { Env } from '../env.ts';
import type { Observed, RequestSpec } from '../test/parity.ts';

import { packageArchive } from '../test/archive.ts';
import { testEnv } from '../test/env.ts';
import {
  publishDocument,
  put,
  seedOrganization,
  seedPublishGrant,
  seedToken,
  withTarball,
} from '../test/npm-fixtures.ts';
import {
  acceptedBodyDifferences,
  compact,
  createRecorder,
  differences,
  normalizeRun,
  observe,
} from '../test/parity.ts';

/**
 * Runs async steps strictly in sequence so parity replay stays aligned with the recording.
 */
async function runSequential<T>(
  items: ReadonlyArray<T>,
  step: (item: T) => Promise<void>,
): Promise<void> {
  let chain = Promise.resolve();
  for (const item of items) {
    chain = chain.then(() => step(item));
  }

  return chain;
}

/**
 * Recorded parity of the registry edge.
 *
 * The recording in `fixtures/matrix.json` holds what the Hono edge answered to every request of the
 * matrix: status, every header and the body verbatim, and how much background work it scheduled.
 * Each request goes to the edge with the same bytes and what a client sees is compared with the
 * recording. Only values that differ from one run to the next are normalized (see `normalizeRun`).
 * The recording pins intentional changes to dist-tag cache headers and the lower query count when
 * the packument and visibility share one read.
 */

// Each case replays a registry flow against the Workers runtime and takes one to two seconds
// alone; the default 5 second limit fails when the machine is busy. This file only, not the
// whole package.
vi.setConfig({ testTimeout: 30_000 });

/**
 * Environments with registry-wide auth on and off. Each is built once so both runs share one env
 * runtime per mode.
 */
const modes: Record<'required' | 'disabled', Env> = {
  required: { ...testEnv, REGISTRY_REQUIRE_AUTH: 'true' },
  disabled: { ...testEnv, REGISTRY_REQUIRE_AUTH: 'false' },
};
type Mode = keyof typeof modes;

/**
 * Running totals, printed once at the end.
 */
const totals = { requests: 0, differing: 0, byGroup: new Map<string, number>() };

/**
 * Differences found by a group, as readable lines.
 */
type Report = Array<string>;

/**
 * Read-only edge response recording.
 */
const recorder = createRecorder('matrix');

/**
 * Sends a request to the edge and compares what came back with the recording. Returns the recorded
 * and the actual answer.
 */
async function compare(
  group: string,
  mode: Mode,
  spec: RequestSpec,
  report: Report,
  testName: string,
): Promise<[Observed, Observed]> {
  const runEnv = modes[mode];
  const actual = await compact(normalizeRun(await observe(runEnv, spec)));
  totals.requests += 1;
  totals.byGroup.set(group, (totals.byGroup.get(group) ?? 0) + 1);
  const expected = recorder.next(testName);
  if (expected === undefined) {
    totals.differing += 1;
    report.push(
      `[${group}/${mode}] ${actual.label}\n    the recording has no answer for this request`,
    );
    return [actual, actual];
  }

  const found = differences(
    expected,
    actual,
    acceptedBodyDifferences.has(spec.path.split(/[?#]/)[0]?.replaceAll(/%2[dD]/g, '-') ?? ''),
  );
  if (found.length > 0) {
    totals.differing += 1;
    report.push(`[${group}/${mode}] ${actual.label}\n    ${found.join('\n    ')}`);
  }

  return [expected, actual];
}

/**
 * The state every read-only case runs against.
 */
type World = Awaited<ReturnType<typeof seedWorld>>;
let world: World;

/**
 * A tarball with a few files and a README.
 */
function parityArchive(name: string, version: string): Uint8Array {
  return packageArchive(name, version, {
    'index.js': 'module.exports = 1;\n',
    'lib/util.js': 'exports.x = 2;\n',
    'README.md': '# parity\n',
  });
}

/**
 * Seeds tokens and packages through the registry itself.
 */
async function seedWorld() {
  // Fixed so that names, and with them paths and bodies, repeat from run to run.
  const id = 'fixture';
  const admin = await seedToken(`parity-admin-${id}`);
  const member = await seedToken(`parity-member-${id}`, { ownerRole: 'member' });
  const scope = `@parity-${id}`;
  await seedOrganization(scope);
  const pub = `parity-pub-${id}`;
  const priv = `parity-priv-${id}`;
  const scoped = `${scope}/lib`;
  const publish = async (name: string, version: string, extra: JsonObject = {}) => {
    const document = {
      ...withTarball(
        publishDocument(name, version, { npmAttachmentName: name.startsWith('@') }),
        parityArchive(name, version),
      ),
      ...extra,
    };
    const response = await put(admin, name, document);
    expect(response.status).toBe(200);
  };
  await publish(pub, '1.0.0');
  await publish(pub, '1.1.0', { 'dist-tags': { latest: '1.1.0', beta: '1.1.0' } });
  await publish(priv, '1.0.0', { access: 'restricted' });
  await publish(scoped, '1.0.0');
  await seedPublishGrant(member, { packageName: pub });
  // A token's first use in five minutes schedules a `last_used_at` write; do
  // it now so it is not paid for inside the comparison.
  await runSequential([admin, member], async (token) => {
    await observe(modes.disabled, { path: '/-/whoami', headers: bearer(token) });
  });

  return { id, admin, member, scope, pub, priv, scoped };
}

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  world = await seedWorld();
});

afterAll(() => {
  process.stdout.write(
    `PARITY TOTALS: ${totals.requests} requests compared, ${totals.differing} differing; ` +
      `by group ${JSON.stringify(Object.fromEntries(totals.byGroup))}\n`,
  );
});

/**
 * Bearer header for a token.
 */
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/**
 * The credential variants every endpoint is probed with.
 */
function callers(w: World): Array<[string, Record<string, string>]> {
  return [
    ['anonymous', {}],
    ['bad token', bearer('fnt_not_a_real_token')],
    ['admin', bearer(w.admin)],
    ['member', bearer(w.member)],
  ];
}

/**
 * One endpoint probe: the request plus whether a valid caller changes state.
 */
type Probe = {
  /**
   * Endpoint identifier, for the report.
   */
  id: string;

  /**
   * Builds the request for a caller's headers.
   */
  request: (headers: Record<string, string>) => RequestSpec;

  /**
   * True when a valid, authorized request would change state; such probes only run for callers that
   * are refused or with an invalid body.
   */
  mutates?: boolean;
};

/**
 * `encodeURIComponent` for package names, as npm writes them in paths.
 */
const enc = encodeURIComponent;

/**
 * Builds a probe for a read-only GET.
 */
const get = (id: string, path: string, extra: Record<string, string> = {}): Probe => ({
  id,
  request: (headers) => ({ path, headers: { ...headers, ...extra }, label: `${id} GET ${path}` }),
});

/**
 * Builds a probe for a request with a JSON body.
 */
const send = (id: string, method: string, path: string, body: unknown, mutates = true): Probe => ({
  id,
  mutates,
  request: (headers) => ({
    method,
    path,
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    label: `${id} ${method} ${path}`,
  }),
});

/**
 * Builds a probe for a bodiless write.
 */
const act = (id: string, method: string, path: string): Probe => ({
  id,
  mutates: true,
  request: (headers) => ({ method, path, headers, label: `${id} ${method} ${path}` }),
});

/**
 * Every endpoint of the API once, with a valid request for the seeded state.
 */
function endpointProbes(w: World): Array<Probe> {
  const pub = enc(w.pub);
  const scoped = enc(w.scoped);
  const tgz = `${w.pub}-1.0.0.tgz`;
  return [
    get('getPing', '/-/ping'),
    get('whoami', '/-/whoami'),
    get('getRegistryKeys', '/-/npm/v1/keys'),
    get('getV1Search', `/-/v1/search?text=${w.id}&size=5`),
    get('getV1Search', '/-/v1/search?size=0'),
    get('getV1Search', '/-/v1/search?size=abc&from=-1'),
    send('postNpmV1SecurityAdvisoriesBulk', 'POST', '/-/npm/v1/security/advisories/bulk', {
      lodash: ['4.17.20'],
    }),
    send('postNpmV1SecurityAuditsQuick', 'POST', '/-/npm/v1/security/audits/quick', {}),
    get('listTokens', '/-/npm/v1/tokens'),
    get('listTokens', '/-/npm/v1/tokens?page=1&perPage=1'),
    send('createToken', 'POST', '/-/npm/v1/tokens', { password: 'x' }, false),
    act('deleteToken', 'DELETE', '/-/npm/v1/tokens/token/abc'),
    get('getProfile', '/-/npm/v1/user'),
    get('getCouchUser', '/-/user/org.couchdb.user:someone'),
    send('updateProfile', 'POST', '/-/npm/v1/user', { fullname: 'x' }, false),
    get('getPackageAttestations', `/-/npm/v1/attestations/${enc(`${w.pub}@1.0.0`)}`),
    get('getScopedPackageAttestations', `/-/npm/v1/attestations/${w.scope}/${enc('lib@1.0.0')}`),
    get('getAggregateDownloadsPoint', '/downloads/point/last-week'),
    get('getAggregateDownloadsRange', '/downloads/range/last-week'),
    get('getDownloadsPoint', `/downloads/point/last-week/${pub}`),
    get('getDownloadsPoint', `/downloads/point/last-week/${pub},${enc(w.priv)}`),
    get('getScopedDownloadsPoint', `/downloads/point/last-week/${scoped}`),
    get('getDownloadsRange', `/downloads/range/2026-01-01:2026-01-07/${pub}`),
    get('getScopedDownloadsRange', `/downloads/range/last-month/${w.scope}/lib`),
    get('listChanges', '/_changes?since=0&limit=5'),
    get('listChanges', '/_changes?since=abc'),
    get('listAllPackages', '/-/all'),
    get('listAllPackagesSince', '/-/all/since?startkey=0'),
    get('listAllPackagesSince', '/-/all/since?startkey=x'),
    send('createHook', 'POST', '/-/npm/v1/hooks/hook', { type: 'bogus' }),
    get('listHooks', '/-/npm/v1/hooks?limit=5&offset=0'),
    get('getHook', '/-/npm/v1/hooks/hook/hook_missing'),
    send('updateHook', 'PUT', '/-/npm/v1/hooks/hook/hook_missing', {
      endpoint: 'https://example.com',
      secret: 's',
    }),
    act('deleteHook', 'DELETE', '/-/npm/v1/hooks/hook/hook_missing'),
    get('getTrustedPublishers', `/-/package/${pub}/trust`),
    send('configureTrustedPublisher', 'POST', `/-/package/${pub}/trust`, [
      { type: 'github', claims: {} },
    ]),
    act('deleteTrustedPublisher', 'DELETE', `/-/package/${pub}/trust/wg_missing`),
    send('stagePackageVersion', 'POST', `/-/stage/package/${pub}`, { not: 'a publish document' }),
    get('getStageItems', '/-/stage?page=0&perPage=5'),
    get('getStagePackageVersion', '/-/stage/stg_missing'),
    act('deleteStagePackageVersion', 'DELETE', '/-/stage/stg_missing'),
    act('approveStagePackageVersion', 'POST', '/-/stage/stg_missing/approve'),
    get('getStagePackageTarball', '/-/stage/stg_missing/tarball'),
    get('getPackageVersionStatus', `/-/package/${pub}/version/1.0.0/status`),
    get('listPackageFiles', `/${pub}/1.0.0/files`),
    get('getPackageFile', `/${pub}/1.0.0/files/index.js`),
    get('getPackageFile', `/${pub}/latest/files/lib/util.js`),
    get('getPackageFile', `/${pub}/1.0.0/files/missing.txt`),
    get('getPackageMetadata', `/${pub}`),
    get('getPackageMetadata', `/${pub}`, { Accept: 'application/vnd.npm.install-v1+json' }),
    get('getPackageMetadata', `/${enc(w.priv)}`),
    get('getPackageMetadata', `/${scoped}`),
    get('getPackageMetadata', `/${enc('no-such-package-parity')}`),
    get('getPackageVersion', `/${pub}/1.0.0`),
    get('getPackageVersion', `/${pub}/beta`),
    get('getPackageVersion', `/${pub}/9.9.9`),
    get('downloadPackageTarball', `/${pub}/-/${tgz}`),
    get('downloadPackageTarball', `/${pub}/-/${tgz}`, { Range: 'bytes=0-9' }),
    get('downloadScopedPackageTarball', `/${scoped}/-/${w.scope}/lib-1.0.0.tgz`),
    get('downloadScopedPackageTarball', `/${scoped}/-/lib-1.0.0.tgz`),
    send('publish', 'PUT', `/${pub}`, { not: 'a publish document' }),
    send('unpublishVersions', 'PUT', `/${pub}/-rev/1-x`, { versions: {} }),
    act('unpublishPackage', 'DELETE', `/${pub}/-rev/1-x`),
    act('deletePackageTarball', 'DELETE', `/${pub}/-/${tgz}/-rev/1-x`),
    act('deleteScopedPackageTarball', 'DELETE', `/${scoped}/-/${w.scope}/lib-1.0.0.tgz/-rev/1-x`),
    get('getPackageVisibility', `/-/package/${pub}/visibility`),
    get('listDistTags', `/-/package/${pub}/dist-tags`),
    send('setDistTag', 'PUT', `/-/package/${pub}/dist-tags/beta`, 'not-a-version'),
    act('deleteDistTag', 'DELETE', `/-/package/${pub}/dist-tags/latest`),
    send('setPackageAccess', 'POST', `/-/package/${pub}/access`, {}),
    send('exchangeOidcToken', 'POST', `/-/npm/v1/oidc/token/exchange/package/${pub}`, null, false),
    send(
      'exchangeOidcInstallToken',
      'POST',
      '/-/tarlane/v1/oidc/token/exchange/install',
      null,
      false,
    ),
  ];
}

function pathMatrixBases(w: World): Array<string> {
  const tgz = `${w.pub}-1.0.0.tgz`;
  return [
    '/-/ping',
    '/-/whoami',
    '/-/v1/search?text=parity&size=2',
    '/_changes?since=0',
    `/${enc(w.pub)}`,
    `/${enc(w.pub)}/1.0.0`,
    `/${enc(w.pub)}/-/${tgz}`,
    `/${enc(w.scoped)}`,
    `/${enc(w.scoped)}/1.0.0`,
    `/${enc(w.scoped)}/-/lib-1.0.0.tgz`,
    `/${enc(w.scoped)}/-/${w.scope}/lib-1.0.0.tgz`,
    `/${enc(w.pub)}/1.0.0/files/lib/util.js`,
    `/-/package/${enc(w.scoped)}/dist-tags`,
    `/-/package/${enc(w.scoped)}/visibility`,
    `/-/package/${enc(w.pub)}/version/1.0.0/status`,
    `/-/npm/v1/attestations/${w.scope}/lib@1.0.0`,
    `/downloads/point/last-week/${enc(w.pub)}`,
    '/-/npm/v1/oidc/token/exchange/package/x',
    '/-/tarlane/v1/oidc/token/exchange/install',
    '/-/stage',
    '/-/openapi.json',
  ];
}

type CountingEnvResult = {
  env: Env;
  counts: { statements: number; tokenLookups: number };
  restore: () => void;
};

/**
 * Counts the statements D1 receives, and the token lookups among them, while restoring `prepare`
 * when the caller finishes.
 */
function countingEnv(mode: Mode): CountingEnvResult {
  const counts = { statements: 0, tokenLookups: 0 };
  const originalPrepare = testEnv.DB.prepare.bind(testEnv.DB);
  const spy = vi.spyOn(testEnv.DB, 'prepare').mockImplementation((query: string) => {
    counts.statements += 1;
    if (query.includes('token_hash') && query.trimStart().toLowerCase().startsWith('select')) {
      counts.tokenLookups += 1;
    }

    return originalPrepare(query);
  });
  return {
    env: modes[mode],
    counts,
    restore: () => {
      spy.mockRestore();
    },
  };
}

describe('endpoint matrix', () => {
  for (const mode of ['required', 'disabled'] as const) {
    it(`answers every endpoint the same with registry auth ${mode === 'required' ? 'required' : 'disabled'}`, async () => {
      const state = expect.getState();
      const testName = state.currentTestName ?? '';
      const report: Report = [];
      const requests = endpointProbes(world).flatMap((probe) =>
        callers(world).map(([caller, headers]) => {
          const spec = probe.request(headers);
          spec.label = `${spec.label ?? ''} as ${caller}`;
          return spec;
        }),
      );
      // Bodies and targets of the mutating probes are invalid or missing, so
      // authorized callers change nothing; flows cover valid writes.
      await runSequential(requests, async (spec) => {
        await compare('endpoints', mode, spec, report, testName);
      });

      expect(report.join('\n')).toBe('');
    });
  }
});

describe('read-only request matrix', () => {
  it('serves conditional requests the same', async () => {
    const state = expect.getState();
    const testName = state.currentTestName ?? '';
    const report: Report = [];
    const pub = enc(world.pub);
    const full = await observe(modes.disabled, { path: `/${pub}`, headers: bearer(world.admin) });
    const etag = full.headers.find(([name]) => name === 'etag')?.[1] ?? '';
    expect(etag).not.toBe('');
    const abbreviated = await observe(modes.disabled, {
      path: `/${pub}`,
      headers: { ...bearer(world.admin), Accept: 'application/vnd.npm.install-v1+json' },
    });
    const abbreviatedTag = abbreviated.headers.find(([name]) => name === 'etag')?.[1] ?? '';
    const tarball = await observe(modes.disabled, {
      path: `/${pub}/-/${world.pub}-1.0.0.tgz`,
      headers: bearer(world.admin),
    });
    const tarballTag = tarball.headers.find(([name]) => name === 'etag')?.[1] ?? '';
    const conditionalCases: ReadonlyArray<readonly [string, string, string | undefined]> = [
      [`/${pub}`, etag, undefined],
      [`/${pub}`, '"other"', undefined],
      [`/${pub}`, `W/${etag}`, undefined],
      [`/${pub}`, '*', undefined],
      [`/${pub}`, abbreviatedTag, 'application/vnd.npm.install-v1+json'],
      [`/${pub}`, etag, 'application/vnd.npm.install-v1+json'],
      [`/${pub}/-/${world.pub}-1.0.0.tgz`, tarballTag, undefined],
      [`/${pub}/-/${world.pub}-1.0.0.tgz`, '"nope"', undefined],
      [`/${pub}/1.0.0`, etag, undefined],
    ];
    await runSequential(conditionalCases, async ([path, tag, accept]) => {
      const headers =
        accept === undefined
          ? { ...bearer(world.admin), 'If-None-Match': tag }
          : { ...bearer(world.admin), 'If-None-Match': tag, Accept: accept };
      await compare('conditional', 'disabled', { path, headers }, report, testName);
    });

    expect(report.join('\n')).toBe('');
  });
});

/**
 * Variations of a path that clients, proxies and attackers produce.
 */
function pathVariants(path: string): Array<string> {
  const variants = new Set<string>([path]);
  const queryStart = path.indexOf('?');
  const pathname = queryStart === -1 ? path : path.slice(0, queryStart);
  const query = queryStart === -1 ? undefined : path.slice(queryStart + 1);
  const withQuery = (value: string) => (query === undefined ? value : `${value}?${query}`);
  variants.add(withQuery(`${pathname}/`));
  variants.add(withQuery(`/${pathname}`));
  variants.add(withQuery(pathname.replace(/\/(?!$)/, '//')));
  variants.add(withQuery(pathname.replace(/\/([^/])/, '//$1').replace(/\/([^/]+)$/, '//$1')));
  variants.add(withQuery(pathname.toUpperCase()));
  variants.add(withQuery(`${pathname};x=1`));
  variants.add(withQuery(`${pathname}%3Bx`));
  variants.add(withQuery(`${pathname}%`));
  variants.add(withQuery(`${pathname}%zz`));
  variants.add(withQuery(`${pathname}%00`));
  variants.add(withQuery(`${pathname}%2F`));
  variants.add(withQuery(`${pathname}%2f`));
  variants.add(withQuery(`${pathname}%252F`));
  variants.add(withQuery(`${pathname}%C3%A9`));
  variants.add(withQuery(`${pathname}/.`));
  variants.add(withQuery(`${pathname}/%2e`));
  variants.add(withQuery(`${pathname}/..`));
  variants.add(withQuery(`${pathname}/%2e%2e/%2e%2e/-/ping`));
  variants.add(withQuery(pathname.replace('/-/', '/%2D/')));
  variants.add(withQuery(pathname.replace(/^\/-\//, '/%2d/')));
  variants.add(
    withQuery(
      pathname.replace(/^\/(.)/, (_all, first: string) => `/%${first.charCodeAt(0).toString(16)}`),
    ),
  );
  variants.add(`${pathname}?${query === undefined ? '' : `${query}&`}x=1&x=2`);
  variants.add(`${pathname}?`);
  variants.add(`${pathname}#frag`);
  variants.add(withQuery(pathname.replace('%2F', '%2f')));
  variants.add(withQuery(pathname.replace('%2F', '/')));
  variants.add(withQuery(pathname.replace('%2F', '%252F')));
  variants.add(withQuery(pathname.replace(/^\/(@)/, '/%40').replace('%2F', '/')));
  variants.add(withQuery(pathname.replace(/^\/(@)/, '/%40')));
  return [...variants].filter((variant) => variant.startsWith('/'));
}

describe('path matrix', () => {
  for (const [mode, auth] of [
    ['required', 'admin'],
    ['required', 'anonymous'],
    ['disabled', 'admin'],
    ['disabled', 'anonymous'],
  ] as const) {
    it(`routes the same under path variations with auth ${mode} as ${auth}`, async () => {
      const state = expect.getState();
      const testName = state.currentTestName ?? '';
      const report: Report = [];
      const headers = auth === 'admin' ? bearer(world.admin) : {};
      const paths = pathMatrixBases(world).flatMap((base) => pathVariants(base));
      await runSequential(paths, async (path) => {
        await compare('paths', mode, { path, headers }, report, testName);
      });

      expect(report.join('\n')).toBe('');
    });
  }

  it('routes the same for every method', async () => {
    const state = expect.getState();
    const testName = state.currentTestName ?? '';
    const report: Report = [];
    const paths = [
      '/-/ping',
      '/-/whoami',
      `/${enc(world.pub)}`,
      `/${enc(world.pub)}/1.0.0`,
      `/${enc(world.pub)}/-/${world.pub}-1.0.0.tgz`,
      `/${enc(world.scoped)}`,
      `/-/package/${enc(world.pub)}/dist-tags/latest`,
      `/-/package/${enc(world.pub)}/access`,
      `/${enc(world.pub)}/-rev/1-x`,
      '/-/npm/v1/oidc/token/exchange/package/x',
      '/-/nope',
      '/',
    ];
    // The Workers runtime refuses to construct a request with a method it does
    // not know, so those never reach a Worker; the rest are probed.
    const sendable = [
      'HEAD',
      'OPTIONS',
      'POST',
      'PUT',
      'DELETE',
      'PATCH',
      'GET',
      'PROPFIND',
      'PURGE',
      'FOO',
    ].filter((method) => {
      try {
        return new Request('http://localhost/', { method }).method === method;
      } catch {
        return false;
      }
    });
    expect(sendable).toEqual(
      expect.arrayContaining(['HEAD', 'OPTIONS', 'POST', 'PUT', 'DELETE', 'PATCH', 'GET']),
    );
    const steps: Array<{ mode: Mode; spec: RequestSpec }> = [];
    for (const method of sendable) {
      for (const mode of ['required', 'disabled'] as const) {
        for (const path of paths) {
          for (const headers of [{}, bearer('fnt_not_a_real_token')]) {
            steps.push({ mode, spec: { method, path, headers } });
          }
        }
      }

      // Readers may also send HEAD with a valid token.
      if (method === 'HEAD') {
        for (const path of paths) {
          steps.push(
            { mode: 'disabled', spec: { method, path, headers: bearer(world.admin) } },
            { mode: 'required', spec: { method, path, headers: bearer(world.admin) } },
          );
        }
      }
    }

    await runSequential(steps, async ({ mode, spec }) => {
      await compare('methods', mode, spec, report, testName);
    });

    expect(report.join('\n')).toBe('');
  });
});

describe('shared per-request state', () => {
  it('looks the token up once per request and runs the statements the recording shows', async () => {
    const state = expect.getState();
    const testName = state.currentTestName ?? '';
    const pub = enc(world.pub);
    const paths = ['/-/whoami', `/${pub}`, `/${pub}/-/${world.pub}-1.0.0.tgz`, `/${pub}/1.0.0`];
    await runSequential(paths, async (path) => {
      const { env: counted, counts, restore } = countingEnv('required');
      try {
        const response = await observe(counted, { path, headers: bearer(world.admin) });
        expect(response.status).toBe(200);
        expect(counts.tokenLookups).toBe(1);
        // The recording pins exact statement counts after consolidating visibility reads.
        const actual: Observed = {
          label: `D1 statements for ${path}`,
          status: 0,
          headers: [],
          body: JSON.stringify(counts),
          binary: false,
          waitUntilCalls: 0,
        };
        const expected = recorder.next(testName);
        expect.soft(actual.body, `D1 statements for ${path}`).toBe(expected?.body);
      } finally {
        restore();
      }
    });
  });

  it('does not share authentication between requests', async () => {
    const { env: counted, counts, restore } = countingEnv('required');
    try {
      await runSequential([0, 1, 2], async () => {
        await observe(counted, { path: '/-/whoami', headers: bearer(world.admin) });
      });

      expect(counts.tokenLookups).toBe(3);
      // A request without a token cannot inherit the previous request's token.
      const anonymous = await observe(counted, { path: '/-/whoami' });
      expect(anonymous.status).toBe(401);
    } finally {
      restore();
    }
  });
});

describe('registry-wide auth gate', () => {
  it('lets only the two OIDC exchange routes through without a token', async () => {
    const state = expect.getState();
    const testName = state.currentTestName ?? '';
    const exempt: Array<string> = [];
    const bases = [
      ...endpointProbes(world).map((probe) => probe.request({}).path),
      '/-/nope',
      '/',
      '/anything/else/entirely',
    ];
    const methods = ['GET', 'POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS'];
    const requests = bases.flatMap((base) =>
      pathVariants(base).flatMap((path) => methods.map((method) => ({ method, path }))),
    );
    await runSequential(requests, async ({ method, path }) => {
      const report: Report = [];
      const [expected, actual] = await compare(
        'gate',
        'required',
        { method, path },
        report,
        testName,
      );
      expect(report.join('\n')).toBe('');
      const isExempt = expected.status !== 401;
      // The edge never lets a request through that the recording shows stopped at the gate.
      expect(actual.status === 401).toBe(!isExempt);
      if (isExempt) {
        exempt.push(`${method} ${path}`);
      }
    });

    // Everything that got past the gate is an OIDC exchange path (any method:
    // the exemption is on the path, as before; wrong methods then find no route).
    const unexpected = exempt.filter((entry) => {
      const path = entry.slice(entry.indexOf(' ') + 1).split(/[?#]/)[0] ?? '';
      const decoded = (() => {
        try {
          return decodeURI(path);
        } catch {
          return path;
        }
      })();
      return (
        !decoded.startsWith('/-/npm/v1/oidc/token/exchange/package/') &&
        decoded !== '/-/tarlane/v1/oidc/token/exchange/install'
      );
    });
    expect(unexpected).toEqual([]);
    expect(exempt.length).toBeGreaterThan(0);
  });
});

type PublishFixture = ReturnType<typeof publishDocument>;

describe('publish validation', () => {
  it('rejects invalid publish documents with the npm error that was recorded', async () => {
    const state = expect.getState();
    const testName = state.currentTestName ?? '';
    const report: Report = [];
    const name = `parity-invalid-${world.id}`;
    const valid = (): PublishFixture =>
      withTarball(publishDocument(name, '1.0.0'), parityArchive(name, '1.0.0'));
    const attachmentName = `${name}-1.0.0.tgz`;
    const cases: Array<[string, (document: PublishFixture) => JsonValue]> = [
      ['no attachments', (d) => ({ ...d, _attachments: {} })],
      [
        'two attachments',
        (d) => ({
          ...d,
          _attachments: { ...d._attachments, 'extra.tgz': d._attachments[attachmentName] },
        }),
      ],
      [
        'attachment name mismatch',
        (d) => ({ ...d, _attachments: { 'other-1.0.0.tgz': d._attachments[attachmentName] } }),
      ],
      ['no versions', (d) => ({ ...d, versions: {} })],
      [
        'two versions',
        (d) => ({
          ...d,
          versions: { ...d.versions, '1.0.1': { ...d.versions['1.0.0'], version: '1.0.1' } },
        }),
      ],
      [
        'bad version string',
        (d) => ({
          ...d,
          versions: { 'not-semver': { ...d.versions['1.0.0'], version: 'not-semver' } },
        }),
      ],
      [
        'version field mismatch',
        (d) => ({ ...d, versions: { '1.0.0': { ...d.versions['1.0.0'], version: '2.0.0' } } }),
      ],
      [
        'manifest name mismatch',
        (d) => ({ ...d, versions: { '1.0.0': { ...d.versions['1.0.0'], name: 'other' } } }),
      ],
      ['document name mismatch', (d) => ({ ...d, name: 'other-name', _id: 'other-name' })],
      ['uppercase name', (d) => ({ ...d, name: 'UPPER', _id: 'UPPER' })],
      ['dist-tag that looks like a version', (d) => ({ ...d, 'dist-tags': { '1.2.3': '1.0.0' } })],
      ['dist-tag points elsewhere', (d) => ({ ...d, 'dist-tags': { latest: '9.9.9' } })],
      ['dist-tags not an object', (d) => ({ ...d, 'dist-tags': 'latest' })],
      ['unknown access', (d) => ({ ...d, access: 'internal' })],
      [
        'bad base64',
        (d) => ({
          ...d,
          _attachments: {
            [attachmentName]: { content_type: 'application/octet-stream', data: '***', length: 3 },
          },
        }),
      ],
      [
        'wrong length',
        (d) => ({
          ...d,
          _attachments: { [attachmentName]: { ...d._attachments[attachmentName], length: 1 } },
        }),
      ],
      ['attachment is not an object', (d) => ({ ...d, _attachments: { [attachmentName]: 'x' } })],
      ['versions is an array', (d) => ({ ...d, versions: [] })],
      [
        'bad shasum',
        (d) => ({
          ...d,
          versions: {
            '1.0.0': {
              ...d.versions['1.0.0'],
              dist: { ...d.versions['1.0.0']?.dist, shasum: 'deadbeef' },
            },
          },
        }),
      ],
      [
        'bad integrity',
        (d) => ({
          ...d,
          versions: {
            '1.0.0': {
              ...d.versions['1.0.0'],
              dist: { ...d.versions['1.0.0']?.dist, integrity: 'sha512-AAAA' },
            },
          },
        }),
      ],
    ];
    const modeCases = (['required', 'disabled'] as const).flatMap((mode) =>
      cases.map(([label, mutate]) => ({ mode, label, mutate })),
    );
    await runSequential(modeCases, async ({ mode, label, mutate }) => {
      const [expected] = await compare(
        'publish-validation',
        mode,
        {
          method: 'PUT',
          path: `/${enc(name)}`,
          headers: { ...bearer(world.admin), 'Content-Type': 'application/json' },
          body: JSON.stringify(mutate(valid())),
          label: `publish: ${label} (${mode})`,
        },
        report,
        testName,
      );
      expect(expected.status).toBeGreaterThanOrEqual(400);
    });

    expect(report.join('\n')).toBe('');
  });
});

describe('recording', () => {
  it('was replayed to the end', () => {
    expect(recorder.unfinished()).toEqual([]);
  });
});
