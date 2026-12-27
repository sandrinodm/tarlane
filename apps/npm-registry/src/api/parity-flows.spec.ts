import type { JsonObject } from '@tarlane/npm';

import { applyD1Migrations } from 'cloudflare:test';
import { Schema } from 'effect';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { Env } from '../env.ts';
import type { Flow, Observed } from '../test/parity.ts';

import { fixtureArchive, packageArchive } from '../test/archive.ts';
import { testEnv } from '../test/env.ts';
import { publishDocument, seedOrganization, seedToken, withTarball } from '../test/npm-fixtures.ts';
import {
  createOidcTestIssuer,
  mockOidcFetch,
  seedOidcWorkload,
  seedOidcWorkloadGrant,
  signOidcTestJwt,
} from '../test/oidc.ts';
import { createRecorder, makeModes, runFlow } from '../test/parity.ts';

/**
 * Runs async steps strictly in sequence so recorded flows replay in deterministic order.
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
 * Gzips text the way a client sending `Content-Encoding: gzip` does.
 */
async function gzip(text: string): Promise<Uint8Array> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * SRI string for bytes.
 */
async function sha512Integrity(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-512', bytes));
  return `sha512-${btoa(String.fromCharCode(...digest))}`;
}

/**
 * Authenticated, state-changing flows replayed against the recording.
 *
 * `fixtures/flows.json` holds what the Hono edge answered, step by step, to each flow on its own
 * package names and tokens. The flow runs again on the edge with fresh names and tokens and every
 * step is compared with the recording after the names, timestamps and generated ids are replaced.
 * See `parity.spec.ts` for the read-only matrix. The recording pins the deliberate wire changes for
 * dist-tag caching, hook secret redaction, and upstream tarball revalidation with source-scoped
 * validators.
 */

/**
 * Turns passthrough to npmjs on, or off again.
 */
async function setPassthrough(enabled: boolean): Promise<void> {
  await testEnv.DB.prepare(
    'UPDATE npm_passthrough_settings SET enabled = ?, min_release_age_seconds = 0 WHERE id = ?',
  )
    .bind(enabled ? 1 : 0, 'default')
    .run();
}

// Each case replays a registry flow against the Workers runtime and takes one to two seconds
// alone; the default 5 second limit fails when the machine is busy. This file only, not the
// whole package.
vi.setConfig({ testTimeout: 30_000 });
const modes = makeModes(testEnv);
const totals = { requests: 0, flows: 0, statuses: {} as Record<number, number> };
const recorder = createRecorder('flows');

const LastSeqSchema = Schema.Struct({ last_seq: Schema.Number });
const HookIdSchema = Schema.Struct({ id: Schema.String });
const StageIdSchema = Schema.Struct({ stageId: Schema.String });
const TrustConfigListSchema = Schema.Array(Schema.Struct({ id: Schema.String }));
const TokenResponseSchema = Schema.Struct({ token: Schema.String });
const WritablePackumentSchema = Schema.Struct({
  _rev: Schema.String,
  'dist-tags': Schema.Record(Schema.String, Schema.String),
  versions: Schema.Record(Schema.String, Schema.JsonObject),
});

function parseJsonBody<S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  observed: Observed,
): S['Type'] {
  return Schema.decodeSync(Schema.fromJsonString(schema))(observed.body);
}

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

afterAll(() => {
  process.stdout.write(
    `PARITY FLOW TOTALS: ${totals.flows} flows, ${totals.requests} requests replayed, ` +
      `statuses ${JSON.stringify(totals.statuses)}\n`,
  );
});

/**
 * Seeds an administrator and a member token owned by a run.
 */
async function seedTokens(ns: string): Promise<{ admin: string; member: string }> {
  return {
    admin: await seedToken(`${ns}-admin`),
    member: await seedToken(`${ns}-member`, { ownerRole: 'member' }),
  };
}

/**
 * Runs a flow and fails with every difference from the recording.
 */
async function expectParity(
  name: string,
  runEnv: Env,
  flow: Flow,
  seed = seedTokens,
): Promise<void> {
  const outcome = await runFlow(name, runEnv, seed, flow, recorder);
  totals.flows += 1;
  totals.requests += outcome.requests;
  for (const [status, count] of Object.entries(outcome.statuses)) {
    totals.statuses[Number(status)] = (totals.statuses[Number(status)] ?? 0) + count;
  }

  expect(outcome.differences.join('\n')).toBe('');
}

/**
 * Bearer header for a token.
 */
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/**
 * JSON request headers for a token.
 */
const jsonAuth = (token: string) => ({
  Authorization: `Bearer ${token}`,
  'Content-Type': 'application/json',
});

/**
 * `encodeURIComponent`, as npm writes package names in paths.
 */
const enc = encodeURIComponent;

/**
 * A publish document with a tarball of a few files.
 */
function document(name: string, version: string, tag = 'latest', extra: JsonObject = {}) {
  return {
    ...withTarball(
      publishDocument(name, version, { tag, npmAttachmentName: name.startsWith('@') }),
      packageArchive(name, version, {
        'index.js': 'module.exports = 1;\n',
        'lib/util.js': 'exports.x = 2;\n',
      }),
    ),
    ...extra,
  };
}

describe('package lifecycle', () => {
  it('publishes, reads, tags, restricts, deprecates and unpublishes as recorded', async () => {
    await expectParity('lifecycle', modes.required, async (c) => {
      const pkg = `${c.ns}-pkg`;
      const path = `/${enc(pkg)}`;
      const auth = bearer(c.admin);
      const json = jsonAuth(c.admin);
      const send = (spec: Parameters<typeof c.send>[0]) => c.send(spec);
      await send({ path: '/-/ping', headers: auth });
      await send({ path: '/-/whoami', headers: auth });
      await send({ method: 'POST', path: '/-/npm/v1/tokens', headers: json, body: '{}' });
      await send({ path: '/-/npm/v1/tokens', headers: auth });
      await send({ path: '/-/npm/v1/user', headers: auth });

      const since = parseJsonBody(
        LastSeqSchema,
        await send({ path: '/_changes?since=now', headers: auth }),
      ).last_seq;

      await send({ path, headers: auth });
      const first = await send({
        method: 'PUT',
        path,
        headers: json,
        body: JSON.stringify(document(pkg, '1.0.0')),
      });
      expect(first.status).toBe(200);
      await send({
        method: 'PUT',
        path,
        headers: json,
        body: JSON.stringify(document(pkg, '1.0.0')),
      });

      const full = await send({ path, headers: auth });
      const etag = full.headers.find(([name]) => name === 'etag')?.[1] ?? '';
      await send({ path, headers: { ...auth, 'If-None-Match': etag } });
      const abbreviated = await send({
        path,
        headers: { ...auth, Accept: 'application/vnd.npm.install-v1+json' },
      });
      await send({
        path,
        headers: {
          ...auth,
          Accept: 'application/vnd.npm.install-v1+json',
          'If-None-Match': abbreviated.headers.find(([name]) => name === 'etag')?.[1] ?? '',
        },
      });
      await send({ path: `${path}/1.0.0`, headers: auth });
      await send({ path: `${path}/latest`, headers: auth });
      await send({ path: `${path}/9.9.9`, headers: auth });
      const tgz = `${path}/-/${pkg}-1.0.0.tgz`;
      const tar = await send({ path: tgz, headers: auth });
      await send({
        path: tgz,
        headers: {
          ...auth,
          'If-None-Match': tar.headers.find(([name]) => name === 'etag')?.[1] ?? '',
        },
      });
      await send({ method: 'HEAD', path: tgz, headers: auth });
      await send({ method: 'HEAD', path, headers: auth });
      await send({ path: `/-/v1/search?text=${c.ns}`, headers: auth });
      await send({ path: `${path}/1.0.0/files`, headers: auth });
      await send({ path: `${path}/1.0.0/files/lib/util.js`, headers: auth });
      await send({ path: `${path}/1.0.0/files/missing`, headers: auth });
      await send({ path: `/-/package/${enc(pkg)}/version/1.0.0/status`, headers: auth });
      await send({ path: `/-/npm/v1/attestations/${enc(`${pkg}@1.0.0`)}`, headers: auth });
      await send({ path: `/downloads/point/last-week/${enc(pkg)}`, headers: auth });
      await send({ path: `/downloads/range/last-week/${enc(pkg)}`, headers: auth });

      const tags = `/-/package/${enc(pkg)}/dist-tags`;
      await send({ path: tags, headers: auth });
      await send({
        method: 'PUT',
        path: `${tags}/beta`,
        headers: json,
        body: JSON.stringify('1.0.0'),
      });
      await send({
        method: 'PUT',
        path: `${tags}/bogus`,
        headers: json,
        body: JSON.stringify('9.9.9'),
      });
      await send({ method: 'PUT', path: `${tags}/beta`, headers: json, body: 'not json' });
      await send({ path: tags, headers: auth });
      await send({ method: 'DELETE', path: `${tags}/beta`, headers: auth });
      await send({ method: 'DELETE', path: `${tags}/latest`, headers: auth });

      await send({ path: `/-/package/${enc(pkg)}/visibility`, headers: auth });
      await send({
        method: 'POST',
        path: `/-/package/${enc(pkg)}/access`,
        headers: json,
        body: JSON.stringify({ access: 'private' }),
      });
      await send({ path: `/-/package/${enc(pkg)}/visibility`, headers: auth });
      await send({ path, headers: bearer(c.member) });
      await send({ path, headers: {} });
      await send({
        method: 'POST',
        path: `/-/package/${enc(pkg)}/access`,
        headers: json,
        body: JSON.stringify({ access: 'public' }),
      });
      await send({
        method: 'POST',
        path: `/-/package/${enc(pkg)}/access`,
        headers: json,
        body: JSON.stringify({}),
      });
      await send({
        method: 'POST',
        path: `/-/package/${enc(pkg)}/access`,
        headers: json,
        body: 'nope',
      });

      const second = await send({
        method: 'PUT',
        path,
        headers: json,
        body: JSON.stringify(document(pkg, '1.1.0', 'next')),
      });
      expect(second.status).toBe(200);

      const writableObserved = await send({ path: `${path}?write=true`, headers: auth });
      const writable = parseJsonBody(Schema.JsonObject, writableObserved);
      const writableVersions = Schema.decodeUnknownSync(
        Schema.Record(Schema.String, Schema.JsonObject),
      )(writable.versions);
      const deprecatedPayload = {
        ...writable,
        versions: {
          ...writableVersions,
          '1.0.0': { ...writableVersions['1.0.0'], deprecated: 'use 1.1.0' },
        },
      };
      const deprecate = await send({
        method: 'PUT',
        path,
        headers: json,
        body: JSON.stringify(deprecatedPayload),
      });
      expect(deprecate.status).toBe(200);
      await send({
        method: 'PUT',
        path,
        headers: json,
        body: JSON.stringify(deprecatedPayload),
      });
      await send({ path, headers: { ...auth, Accept: 'application/vnd.npm.install-v1+json' } });

      const currentObserved = await send({ path: `${path}?write=true`, headers: auth });
      const currentRaw = parseJsonBody(Schema.JsonObject, currentObserved);
      const currentMeta = parseJsonBody(WritablePackumentSchema, currentObserved);
      const { '1.1.0': _removed, ...remainingVersions } = currentMeta.versions;
      const updatedPackument = {
        ...currentRaw,
        versions: remainingVersions,
        'dist-tags': { latest: '1.0.0' },
      };
      await send({
        method: 'PUT',
        path: `${path}/-rev/0-stale`,
        headers: json,
        body: JSON.stringify(updatedPackument),
      });
      await send({
        method: 'PUT',
        path: `${path}/-rev/${currentMeta._rev}`,
        headers: json,
        body: JSON.stringify(updatedPackument),
      });
      const afterUnpublish = parseJsonBody(
        WritablePackumentSchema,
        await send({ path: `${path}?write=true`, headers: auth }),
      );
      await send({
        method: 'DELETE',
        path: `${path}/-/${pkg}-1.1.0.tgz/-rev/${afterUnpublish._rev}`,
        headers: auth,
      });
      await send({
        method: 'DELETE',
        path: `${path}/-/${pkg}-1.0.0.tgz/-rev/${afterUnpublish._rev}`,
        headers: auth,
      });
      await send({ path: `${path}/-/${pkg}-1.1.0.tgz`, headers: auth });
      await send({ path: `/_changes?since=${since}&limit=50`, headers: auth });

      const final = parseJsonBody(
        WritablePackumentSchema,
        await send({ path: `${path}?write=true`, headers: auth }),
      );
      await send({ method: 'DELETE', path: `${path}/-rev/${final._rev}`, headers: auth });
      await send({ path, headers: auth });
    });
  });

  it('serves scoped packages in every spelling as recorded', async () => {
    await expectParity('scoped', modes.required, async (c) => {
      const scope = `@${c.ns}`;
      await seedOrganization(scope);
      const pkg = `${scope}/lib`;
      const auth = bearer(c.admin);
      const json = jsonAuth(c.admin);
      const published = await c.send({
        method: 'PUT',
        path: `/${enc(pkg)}`,
        headers: json,
        body: JSON.stringify(document(pkg, '1.0.0')),
      });
      expect(published.status).toBe(200);
      const spellings = [
        (rest: string) => `/${enc(pkg)}${rest}`,
        (rest: string) => `/${pkg}${rest}`,
        (rest: string) => `/%40${c.ns}%2Flib${rest}`,
        (rest: string) => `/%40${c.ns}%2flib${rest}`,
        (rest: string) => `/%40${c.ns}/lib${rest}`,
        (rest: string) => `/@${c.ns}%2flib${rest}`,
      ];
      await runSequential(spellings, async (spelling) => {
        await c.send({ path: spelling(''), headers: auth });
        await c.send({ path: spelling('/1.0.0'), headers: auth });
        await c.send({ path: spelling('/-/lib-1.0.0.tgz'), headers: auth });
        await c.send({ path: spelling(`/-/${scope}/lib-1.0.0.tgz`), headers: auth });
        await c.send({ path: spelling('/1.0.0/files/index.js'), headers: auth });
      });

      const packageSpellings = [
        (rest: string) => `/-/package/${enc(pkg)}${rest}`,
        (rest: string) => `/-/package/${pkg}${rest}`,
        (rest: string) => `/-/package/%40${c.ns}%2Flib${rest}`,
        (rest: string) => `/-/package/%40${c.ns}/lib${rest}`,
      ];
      await runSequential(packageSpellings, async (spelling) => {
        await c.send({ path: spelling('/dist-tags'), headers: auth });
        await c.send({ path: spelling('/visibility'), headers: auth });
        await c.send({ path: spelling('/version/1.0.0/status'), headers: auth });
        await c.send({ path: spelling('/trust'), headers: auth });
        await c.send({
          method: 'PUT',
          path: spelling('/dist-tags/beta'),
          headers: json,
          body: JSON.stringify('1.0.0'),
        });
      });

      await c.send({ path: `/-/npm/v1/attestations/${scope}/lib@1.0.0`, headers: auth });
      await c.send({ path: `/-/npm/v1/attestations/${enc(`${pkg}@1.0.0`)}`, headers: auth });
      await c.send({ path: `/downloads/point/last-week/${pkg}`, headers: auth });
      await c.send({ path: `/downloads/point/last-week/${enc(pkg)}`, headers: auth });
      const stageSpellings = [
        (rest: string) => `/-/stage/package/${enc(pkg)}${rest}`,
        (rest: string) => `/-/stage/package/${pkg}${rest}`,
        (rest: string) => `/-/stage/package/%40${c.ns}/lib${rest}`,
      ];
      await runSequential(stageSpellings, async (spelling) => {
        await c.send({
          method: 'POST',
          path: spelling(''),
          headers: json,
          body: JSON.stringify(document(pkg, '1.0.1')),
        });
      });
    });
  });
});

describe('request bodies', () => {
  it('rejects, limits and decodes publish bodies as recorded', async () => {
    const small: Env = { ...modes.disabled, MAX_JSON_BODY_BYTES: '600' };
    await expectParity('bodies', small, async (c) => {
      const pkg = `${c.ns}-pkg`;
      const path = `/${enc(pkg)}`;
      const json = jsonAuth(c.admin);
      const doc = document(pkg, '1.0.0');
      const text = JSON.stringify(doc);
      expect(text.length).toBeGreaterThan(600);

      await c.send({ method: 'PUT', path, headers: json, body: 'not json' });
      await c.send({ method: 'PUT', path, headers: json, body: '' });
      await c.send({ method: 'PUT', path, headers: json, body: '[]' });
      await c.send({ method: 'PUT', path, headers: json, body: JSON.stringify({ name: pkg }) });
      await c.send({
        method: 'PUT',
        path,
        headers: json,
        body: JSON.stringify({ ...doc, name: 'other-name' }),
      });
      await c.send({ method: 'PUT', path, headers: json, body: text });
      await c.send({
        method: 'PUT',
        path,
        headers: { ...json, 'Content-Length': '999999' },
        body: JSON.stringify({ small: true }),
      });
      await c.send({
        method: 'PUT',
        path,
        headers: json,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(text));
            controller.close();
          },
        }),
      });
      await c.send({
        method: 'PUT',
        path,
        headers: { ...json, 'Content-Encoding': 'gzip' },
        body: 'not gzip',
      });
    });
    const roomy = { ...modes.disabled };
    await expectParity('gzip', roomy, async (c) => {
      const pkg = `${c.ns}-pkg`;
      const path = `/${enc(pkg)}`;
      const json = jsonAuth(c.admin);
      const compressed = await gzip(JSON.stringify(document(pkg, '1.0.0')));
      const published = await c.send({
        method: 'PUT',
        path,
        headers: { ...json, 'Content-Encoding': 'gzip' },
        body: compressed,
      });
      expect(published.status).toBe(200);
      await c.send({
        method: 'PUT',
        path,
        headers: { ...json, 'Content-Encoding': 'gzip' },
        body: compressed,
      });
      await c.send({ path, headers: bearer(c.admin) });
      // A large body streams through the edge: about 5 MB of base64 attachment.
      const bigPackage = `${c.ns}-big`;
      const big = fixtureArchive(
        {
          'package.json': JSON.stringify({ name: bigPackage, version: '1.0.0' }),
          'data.txt': 'x'.repeat(3_500_000),
        },
        0,
      );
      const published2 = await c.send({
        method: 'PUT',
        path: `/${enc(bigPackage)}`,
        headers: json,
        body: JSON.stringify(withTarball(publishDocument(bigPackage, '1.0.0'), big)),
      });
      expect(published2.status).toBe(200);
      const downloaded = await c.send({
        path: `/${enc(bigPackage)}/-/${bigPackage}-1.0.0.tgz`,
        headers: bearer(c.admin),
      });
      expect(downloaded.binary).toBe(true);
      await c.send({
        path: `/${enc(bigPackage)}/-/${bigPackage}-1.0.0.tgz`,
        headers: { ...bearer(c.admin), Range: 'bytes=10-19' },
      });
    });
  });
});

describe('hooks', () => {
  it('manages hooks and delivers them after a write as recorded', async () => {
    await expectParity('hooks', modes.required, async (c) => {
      const delivered: Array<{ url: string; method: string; headers: Array<string> }> = [];
      vi.stubGlobal(
        'fetch',
        vi.fn<typeof fetch>(async (input, init) => {
          const request = input instanceof Request ? input : new Request(input, init);
          delivered.push({
            url: request.url,
            method: request.method,
            headers: [...request.headers.keys()].toSorted(),
          });
          return new Response('ok', { status: 200 });
        }),
      );
      const pkg = `${c.ns}-pkg`;
      const auth = bearer(c.admin);
      const json = jsonAuth(c.admin);
      const endpoint = `https://hooks.example.com/${c.ns}`;
      await c.send({ method: 'POST', path: '/-/npm/v1/hooks/hook', headers: json, body: 'nope' });
      await c.send({
        method: 'POST',
        path: '/-/npm/v1/hooks/hook',
        headers: json,
        body: JSON.stringify({ type: 'bogus' }),
      });
      await c.send({
        method: 'POST',
        path: '/-/npm/v1/hooks/hook',
        headers: json,
        body: JSON.stringify({
          type: 'package',
          name: pkg,
          endpoint: 'http://insecure.example.com',
          secret: 's',
        }),
      });
      const created = await c.send({
        method: 'POST',
        path: '/-/npm/v1/hooks/hook',
        headers: json,
        body: JSON.stringify({ type: 'package', name: pkg, endpoint, secret: 'shh' }),
      });
      expect(created.status).toBe(200);
      const hookId = parseJsonBody(HookIdSchema, created).id;
      await c.send({ path: '/-/npm/v1/hooks', headers: auth });
      await c.send({ path: `/-/npm/v1/hooks?package=${enc(pkg)}&limit=1&offset=0`, headers: auth });
      await c.send({ path: `/-/npm/v1/hooks/hook/${hookId}`, headers: auth });
      await c.send({ path: `/-/npm/v1/hooks/hook/${hookId}`, headers: bearer(c.member) });
      await c.send({
        method: 'PUT',
        path: `/-/npm/v1/hooks/hook/${hookId}`,
        headers: json,
        body: JSON.stringify({ endpoint: `${endpoint}/v2`, secret: 'shh2' }),
      });

      // A write triggers delivery through background work.
      const published = await c.send({
        method: 'PUT',
        path: `/${enc(pkg)}`,
        headers: json,
        body: JSON.stringify(document(pkg, '1.0.0')),
      });
      expect(published.status).toBe(200);
      expect(delivered.length).toBeGreaterThan(0);
      c.note('hook deliveries', delivered);

      await c.send({ method: 'DELETE', path: `/-/npm/v1/hooks/hook/${hookId}`, headers: auth });
      await c.send({ method: 'DELETE', path: `/-/npm/v1/hooks/hook/${hookId}`, headers: auth });
      await c.send({ path: `/-/npm/v1/hooks/hook/${hookId}`, headers: auth });
    });
  });
});

describe('staged publishing', () => {
  it('stages, lists, approves and discards as recorded', async () => {
    await expectParity('stage', modes.required, async (c) => {
      const pkg = `${c.ns}-pkg`;
      const auth = bearer(c.admin);
      const json = jsonAuth(c.admin);
      await c.send({
        method: 'POST',
        path: `/-/stage/package/${enc(pkg)}`,
        headers: json,
        body: 'nope',
      });
      const staged = await c.send({
        method: 'POST',
        path: `/-/stage/package/${enc(pkg)}`,
        headers: json,
        body: JSON.stringify(document(pkg, '1.0.0')),
      });
      expect(staged.status).toBe(201);
      const stageId = parseJsonBody(StageIdSchema, staged).stageId;
      await c.send({
        method: 'POST',
        path: `/-/stage/package/${enc(pkg)}`,
        headers: json,
        body: JSON.stringify(document(pkg, '1.0.0')),
      });
      await c.send({ path: `/-/package/${enc(pkg)}/version/1.0.0/status`, headers: auth });
      await c.send({ path: `/-/stage?package=${enc(pkg)}`, headers: auth });
      await c.send({ path: `/-/stage?package=${enc(pkg)}&page=0&perPage=1`, headers: auth });
      await c.send({ path: `/-/stage/${stageId}`, headers: auth });
      await c.send({ path: `/-/stage/${stageId}`, headers: bearer(c.member) });
      const tarballResponse = await c.send({ path: `/-/stage/${stageId}/tarball`, headers: auth });
      expect(tarballResponse.status).toBe(200);
      await c.send({ path: `/${enc(pkg)}`, headers: auth });
      await c.send({ method: 'POST', path: `/-/stage/${stageId}/approve`, headers: auth });
      await c.send({ method: 'POST', path: `/-/stage/${stageId}/approve`, headers: auth });
      await c.send({ path: `/-/package/${enc(pkg)}/version/1.0.0/status`, headers: auth });
      await c.send({ path: `/${enc(pkg)}`, headers: auth });

      const discarded = await c.send({
        method: 'POST',
        path: `/-/stage/package/${enc(pkg)}`,
        headers: json,
        body: JSON.stringify(document(pkg, '1.1.0')),
      });
      const discardId = parseJsonBody(StageIdSchema, discarded).stageId;
      await c.send({ method: 'DELETE', path: `/-/stage/${discardId}`, headers: auth });
      await c.send({ method: 'DELETE', path: `/-/stage/${discardId}`, headers: auth });
      await c.send({ path: `/-/stage/${discardId}`, headers: auth });
    });
  });
});

describe('trusted publisher configuration', () => {
  it('adds, lists and revokes trusted publishers as recorded', async () => {
    await expectParity('trust', modes.required, async (c) => {
      vi.stubGlobal(
        'fetch',
        vi.fn<typeof fetch>(async () => Response.json({ id: 1234, owner: { id: 5678 } })),
      );
      const pkg = `${c.ns}-pkg`;
      const auth = bearer(c.admin);
      const json = jsonAuth(c.admin);
      const published = await c.send({
        method: 'PUT',
        path: `/${enc(pkg)}`,
        headers: json,
        body: JSON.stringify(document(pkg, '1.0.0')),
      });
      expect(published.status).toBe(200);
      const trust = `/-/package/${enc(pkg)}/trust`;
      const config = {
        type: 'github',
        claims: {
          repository: `acme/${c.ns}`,
          workflow_ref: { file: 'publish.yml' },
          environment: 'production',
        },
      };
      await c.send({ path: trust, headers: auth });
      await c.send({ path: trust, headers: bearer(c.member) });
      await c.send({ method: 'POST', path: trust, headers: json, body: 'nope' });
      await c.send({
        method: 'POST',
        path: trust,
        headers: json,
        body: JSON.stringify([{ type: 'github', claims: {} }]),
      });
      await c.send({
        method: 'POST',
        path: trust,
        headers: json,
        body: JSON.stringify([{ type: 'github', claims: { repository: '../user' } }]),
      });
      const created = await c.send({
        method: 'POST',
        path: trust,
        headers: json,
        body: JSON.stringify([config]),
      });
      expect(created.status).toBe(200);
      const configId = parseJsonBody(TrustConfigListSchema, created)[0]?.id ?? '';
      await c.send({ method: 'POST', path: trust, headers: json, body: JSON.stringify([config]) });
      await c.send({ path: trust, headers: auth });
      await c.send({ method: 'DELETE', path: `${trust}/${configId}`, headers: bearer(c.member) });
      await c.send({ method: 'DELETE', path: `${trust}/${configId}`, headers: auth });
      await c.send({ method: 'DELETE', path: `${trust}/${configId}`, headers: auth });
      await c.send({ path: trust, headers: auth });
    });
  });
});

describe('OIDC token exchange', () => {
  const audience = testEnv.OIDC_AUDIENCE;

  it('exchanges a GitHub token for a publish token and a Vercel token for an install token as recorded', async () => {
    // Both runs share the issuers: providers' keys are cached per issuer, so a
    // second run signing with a new key would be refused by design.
    const github = await createOidcTestIssuer('https://token.actions.githubusercontent.com');
    const vercel = await createOidcTestIssuer('https://oidc.vercel.com/acme');
    await expectParity('oidc', modes.required, async (c) => {
      const pkg = `${c.ns}-pkg`;
      const admin = jsonAuth(c.admin);
      const published = await c.send({
        method: 'PUT',
        path: `/${enc(pkg)}`,
        headers: admin,
        body: JSON.stringify(document(pkg, '1.0.0')),
      });
      expect(published.status).toBe(200);

      // GitHub trusted publishing: the workload is configured for this package only.
      const repository = `acme/${c.ns}`;
      const workloadId = await seedOidcWorkload(testEnv, {
        provider: 'github',
        claims: { repository, workflow_ref: { file: 'publish.yml' }, environment: 'production' },
        subjectOwnerId: '456',
        subjectId: '123',
        audience,
      });
      await seedOidcWorkloadGrant(testEnv, { workloadId, packageName: pkg });
      vi.stubGlobal('fetch', mockOidcFetch(github));
      const now = Math.floor(Date.now() / 1000);
      const githubJwt = await signOidcTestJwt(github, {
        iss: github.issuer,
        sub: `repo:${repository}:environment:production`,
        aud: audience,
        exp: now + 300,
        iat: now - 30,
        jti: crypto.randomUUID(),
        repository,
        repository_id: '123',
        repository_owner_id: '456',
        ref: 'refs/heads/main',
        sha: 'abc123',
        run_id: '1001',
        run_attempt: '1',
        workflow_ref: `${repository}/.github/workflows/publish.yml@refs/heads/main`,
        environment: 'production',
      });
      const exchange = `/-/npm/v1/oidc/token/exchange/package/${enc(pkg)}`;
      // The exchange routes are the only ones reachable without a registry token.
      await c.send({ method: 'POST', path: exchange });
      await c.send({ method: 'POST', path: exchange, headers: { Authorization: 'Basic abc' } });
      await c.send({ method: 'POST', path: exchange, headers: bearer('not.a.jwt') });
      const exchanged = await c.send({
        method: 'POST',
        path: exchange,
        headers: bearer(githubJwt),
      });
      expect(exchanged.status).toBe(201);
      const sessionToken = parseJsonBody(TokenResponseSchema, exchanged).token;
      await c.send({ method: 'POST', path: exchange, headers: bearer(githubJwt) });
      await c.send({
        method: 'POST',
        path: '/-/npm/v1/oidc/token/exchange/package/',
        headers: bearer(githubJwt),
      });
      await c.send({ method: 'POST', path: `${exchange}/extra`, headers: bearer(githubJwt) });
      await c.send({ method: 'GET', path: exchange, headers: bearer(githubJwt) });
      // The minted session publishes, and cannot do what a trusted session may not.
      const next = await c.send({
        method: 'PUT',
        path: `/${enc(pkg)}`,
        headers: jsonAuth(sessionToken),
        body: JSON.stringify(document(pkg, '1.0.1')),
      });
      expect(next.status).toBe(200);
      await c.send({ path: `/-/whoami`, headers: bearer(sessionToken) });
      await c.send({
        method: 'POST',
        path: `/-/package/${enc(pkg)}/access`,
        headers: jsonAuth(sessionToken),
        body: '{"access":"private"}',
      });
      await c.send({ path: `/-/package/${enc(pkg)}/trust`, headers: bearer(sessionToken) });

      // Vercel install exchange: read access to the granted package.
      const compact = c.ns.replaceAll('-', '');
      const project = { ownerId: `team_${compact}`, projectId: `prj_${compact}` };
      const installWorkload = await seedOidcWorkload(testEnv, {
        provider: 'vercel',
        claims: {
          owner_id: project.ownerId,
          project_id: project.projectId,
          environments: ['production'],
        },
        subjectOwnerId: project.ownerId,
        subjectId: project.projectId,
        audience,
      });
      await seedOidcWorkloadGrant(testEnv, {
        workloadId: installWorkload,
        packageName: pkg,
        permission: 'read',
      });
      vi.stubGlobal('fetch', mockOidcFetch(vercel));
      const vercelJwt = await signOidcTestJwt(vercel, {
        iss: vercel.issuer,
        sub: `owner:acme:project:web:environment:production:${crypto.randomUUID()}`,
        aud: audience,
        exp: now + 3600,
        iat: now - 5,
        owner_id: project.ownerId,
        project_id: project.projectId,
        environment: 'production',
      });
      const install = '/-/tarlane/v1/oidc/token/exchange/install';
      await c.send({ method: 'POST', path: install });
      await c.send({ method: 'POST', path: install, headers: bearer('not.a.jwt') });
      const installed = await c.send({
        method: 'POST',
        path: install,
        headers: {
          ...bearer(vercelJwt),
          'X-Tarlane-Deployment-Id': 'dpl_123',
          'X-Tarlane-Git-Sha': 'abc123',
        },
      });
      expect(installed.status).toBe(201);
      const readToken = parseJsonBody(TokenResponseSchema, installed).token;
      await c.send({ method: 'POST', path: `${install}/extra`, headers: bearer(vercelJwt) });
      await c.send({ path: `/${enc(pkg)}`, headers: bearer(readToken) });
      await c.send({ path: `/${enc(pkg)}/-/${pkg}-1.0.0.tgz`, headers: bearer(readToken) });
      await c.send({
        method: 'PUT',
        path: `/${enc(pkg)}`,
        headers: jsonAuth(readToken),
        body: JSON.stringify(document(pkg, '1.0.2')),
      });
      await c.send({ path: '/-/stage', headers: bearer(readToken) });
    });
  });
});

describe('upstream passthrough', () => {
  it('proxies metadata, streams and caches tarballs and forwards audits as recorded', async () => {
    await setPassthrough(true);
    try {
      await expectParity('passthrough', modes.disabled, async (c) => {
        const pkg = `${c.ns}-up`;
        // The tarball bytes carry no run-specific value, so both edges serve identical bytes.
        const fixed = new Uint8Array(40_000).map((_, index) => (index * 7) % 256);
        const integrity = await sha512Integrity(fixed);
        const calls: Array<string> = [];
        vi.stubGlobal(
          'fetch',
          vi.fn<typeof fetch>(async (input, init) => {
            const request = input instanceof Request ? input : new Request(input, init);
            const url = new URL(request.url);
            calls.push(`${request.method} ${url.pathname.replaceAll(c.ns, 'NS')}`);
            if (url.pathname.endsWith('.tgz')) {
              return new Response(fixed, {
                status: 200,
                headers: {
                  'Content-Length': String(fixed.byteLength),
                  'Content-Type': 'application/octet-stream',
                },
              });
            }

            if (url.pathname === '/-/npm/v1/keys') {
              return Response.json({
                keys: [
                  {
                    keyid: 'SHA256:U0XAq5A5Kqu1oEZ4+Xzvc1zNQ1gVLt5/7qwrGxja2OI',
                    keytype: 'ecdsa-sha2-nistp256',
                    scheme: 'ecdsa-sha2-nistp256',
                    key: 'dXBzdHJlYW0tdGVzdC1zcGtpLXB1YmxpYy1rZXktYnl0ZXM=',
                  },
                ],
              });
            }

            if (url.pathname === '/-/npm/v1/security/advisories/bulk') {
              return Response.json({ [pkg]: [{ id: 1, title: 'upstream advisory' }] });
            }

            if (url.pathname === `/${enc(pkg)}/1.0.0`) {
              return Response.json({ name: pkg, version: '1.0.0', dist: { integrity } });
            }

            if (url.pathname === `/${enc(pkg)}`) {
              return Response.json({
                name: pkg,
                'dist-tags': { latest: '1.0.0' },
                versions: {
                  '1.0.0': {
                    name: pkg,
                    version: '1.0.0',
                    dist: {
                      integrity,
                      tarball: `https://registry.npmjs.org/${enc(pkg)}/-/${pkg}-1.0.0.tgz`,
                    },
                  },
                },
              });
            }

            return new Response('not found', { status: 404 });
          }),
        );
        const auth = bearer(c.admin);
        const tgz = `/${enc(pkg)}/-/${pkg}-1.0.0.tgz`;
        await c.send({
          path: `/${enc(pkg)}`,
          headers: { ...auth, Accept: 'application/vnd.npm.install-v1+json' },
        });
        await c.send({ path: `/${enc(pkg)}`, headers: auth });
        await c.send({ path: `/${enc(pkg)}/1.0.0`, headers: auth });
        await c.send({ path: `/${enc(pkg)}/9.9.9`, headers: auth });
        // First download streams from upstream and fills the cache in the background.
        const first = await c.send({
          path: `${tgz}?npm_upstream=npmjs&npm_version=1.0.0`,
          headers: auth,
        });
        expect(first.status).toBe(200);
        expect(first.binary).toBe(true);
        c.note('upstream calls after the first download', calls);
        // The second is served from the verified cache copy.
        const second = await c.send({
          path: `${tgz}?npm_upstream=npmjs&npm_version=1.0.0`,
          headers: auth,
        });
        expect(second.status).toBe(200);
        expect(second.body).toBe(first.body);
        // The cache fill ran in the background and the second download did not go upstream again.
        expect(calls.filter((call) => call.endsWith('.tgz'))).toHaveLength(1);
        c.note('upstream calls after the second download', calls);
        await c.send({
          method: 'HEAD',
          path: `${tgz}?npm_upstream=npmjs&npm_version=1.0.0`,
          headers: auth,
        });
        await c.send({ path: tgz, headers: auth });
        await c.send({ path: '/-/npm/v1/keys', headers: auth });
        await c.send({
          method: 'POST',
          path: '/-/npm/v1/security/advisories/bulk',
          headers: jsonAuth(c.admin),
          body: JSON.stringify({ [pkg]: ['1.0.0'] }),
        });
        await c.send({
          method: 'POST',
          path: '/-/npm/v1/security/audits/quick',
          headers: jsonAuth(c.admin),
          body: '{}',
        });
        c.note('upstream calls at the end', calls);
      });
    } finally {
      await setPassthrough(false);
    }
  });
});

describe('recording', () => {
  it('was replayed to the end', () => {
    expect(recorder.unfinished()).toEqual([]);
  });
});
