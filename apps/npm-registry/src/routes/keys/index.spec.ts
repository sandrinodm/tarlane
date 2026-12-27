import type { Schema } from 'effect';

import { hashTokenSecret, maskTokenSecret, tokenPrefixForSecret } from '@tarlane/credentials';
import { applyD1Migrations } from 'cloudflare:test';
import { createPublicKey, verify } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../env.ts';

import { runNpmCleanup } from '../../packages/cleanup/index.ts';
import { packageArchive } from '../../test/archive.ts';
import { testEnv } from '../../test/env.ts';
import { fetchApi } from '../../test/fetch-api.ts';
import { seedRegistryTokenOwner } from '../../test/registry-auth.ts';
import { runRegistry } from '../../test/run.ts';

async function validKeyFor(rawSeed: string) {
  const bytes = new TextEncoder().encode(`spki-public-key-${rawSeed}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const keyid = `SHA256:${btoa(String.fromCharCode(...digest)).replace(/=+$/u, '')}`;
  return {
    expires: null,
    keyid,
    keytype: 'ecdsa-sha2-nistp256',
    scheme: 'ecdsa-sha2-nistp256',
    key: btoa(String.fromCharCode(...bytes)),
  };
}

function decodeBase64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

function isArrayBuffer(value: unknown): value is ArrayBuffer {
  return Object.prototype.toString.call(value) === '[object ArrayBuffer]';
}

function insertUpstreamRegistry(id: string, url: string, enabled: number, sortOrder: number) {
  return testEnv.DB.prepare(
    `
      INSERT INTO npm_upstream_registries (id, name, url, enabled, sort_order, request_timeout_ms, on_error, scopes_json)
      VALUES (?, ?, ?, ?, ?, 10000, 'stop', '["vendor"]')
    `,
  )
    .bind(id, id, url, enabled, sortOrder)
    .run();
}

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await testEnv.DB.prepare('DELETE FROM npm_registry_signing_keys').run();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await testEnv.DB.prepare('UPDATE npm_passthrough_settings SET enabled = 0 WHERE id = ?')
    .bind('default')
    .run();
});

describe('registry signatures', () => {
  it('also serves upstream keys so passthrough packages keep verifiable signatures', async () => {
    await testEnv.DB.prepare('UPDATE npm_passthrough_settings SET enabled = 1 WHERE id = ?')
      .bind('default')
      .run();
    const upstreamKey = await validKeyFor('upstream');
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => Response.json({ keys: [upstreamKey] })),
    );
    const token = await seedToken();
    const withoutOwnKey = await (
      await fetchWith({}, '/-/npm/v1/keys', token)
    ).json<{ keys: Array<unknown> }>();
    const withOwnKey = await (
      await fetchWith({ NPM_SIGNING_PRIVATE_KEY: await generatePkcs8() }, '/-/npm/v1/keys', token)
    ).json<{ keys: Array<{ keyid: string }> }>();

    expect(withoutOwnKey.keys).toEqual([upstreamKey]);
    expect(withOwnKey.keys.map((key) => key.keyid)).toEqual([
      expect.stringMatching(/^SHA256:/),
      upstreamKey.keyid,
    ]);
  });

  it('merges keys from scoped upstreams, deduplicated by key id, skipping disabled ones', async () => {
    await testEnv.DB.prepare('UPDATE npm_passthrough_settings SET enabled = 1 WHERE id = ?')
      .bind('default')
      .run();
    await testEnv.DB.prepare('DELETE FROM npm_upstream_registries WHERE id IN (?, ?)')
      .bind('scoped-vendor', 'scoped-off')
      .run();
    await insertUpstreamRegistry('scoped-vendor', 'https://vendor.example.com/', 1, 900);
    await insertUpstreamRegistry('scoped-off', 'https://off.example.com/', 0, 901);
    const keyA = await validKeyFor('a');
    const keyB = await validKeyFor('b');
    const hosts: Array<string> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (request, init) => {
        const { host } = new URL(new Request(request, init).url);
        hosts.push(host);
        return host === 'vendor.example.com'
          ? Response.json({ keys: [keyB, { ...keyA, expires: '2099-01-01T00:00:00Z' }] })
          : Response.json({ keys: [keyA] });
      }),
    );
    try {
      const token = await seedToken();
      const body = await (
        await fetchWith({}, '/-/npm/v1/keys', token)
      ).json<{
        keys: Array<{ keyid: string; key: string; expires: string | null }>;
      }>();
      expect(body.keys.map((key) => key.keyid)).toEqual([keyA.keyid, keyB.keyid]);
      expect(body.keys[0]?.expires).toBeNull();
      expect(hosts).not.toContain('off.example.com');
      expect(hosts).toContain('vendor.example.com');
    } finally {
      await testEnv.DB.prepare('DELETE FROM npm_upstream_registries WHERE id IN (?, ?)')
        .bind('scoped-vendor', 'scoped-off')
        .run();
    }
  });

  it('reports signatures as unsupported without a signing key', async () => {
    const token = await seedToken();
    const response = await fetchWith({}, '/-/npm/v1/keys', token);
    expect(response.status).toBe(404);
  });

  it('serves the public key and signs published versions the way npm verifies them', async () => {
    const signingEnv = { NPM_SIGNING_PRIVATE_KEY: await generatePkcs8() };
    const token = await seedToken();
    const packageName = `signed-${crypto.randomUUID()}`;
    const published = await fetchWith(signingEnv, `/${packageName}`, token, {
      method: 'PUT',
      body: JSON.stringify(publishDocument(packageName)),
    });
    const keys = await (
      await fetchWith(signingEnv, '/-/npm/v1/keys', token)
    ).json<{
      keys: Array<{ keyid: string; key: string; keytype: string }>;
    }>();
    const manifest = await (
      await fetchWith(signingEnv, `/${packageName}/1.0.0`, token)
    ).json<{
      _id: string;
      dist: { integrity: string; signatures: Array<{ keyid: string; sig: string }> };
    }>();

    const [key] = keys.keys;
    const [signature] = manifest.dist.signatures;
    const publicKey = createPublicKey(
      `-----BEGIN PUBLIC KEY-----\n${key?.key}\n-----END PUBLIC KEY-----`,
    );
    const message = new TextEncoder().encode(`${packageName}@1.0.0:${manifest.dist.integrity}`);

    expect(published.status).toBe(200);
    expect(key?.keytype).toBe('ecdsa-sha2-nistp256');
    expect(signature?.keyid).toBe(key?.keyid);
    expect(verify('sha256', message, publicKey, decodeBase64(signature?.sig ?? ''))).toBe(true);
  });

  it('retains old public keys across rotation and disabling signing', async () => {
    const token = await seedToken();
    const packageName = `rotated-${crypto.randomUUID()}`;
    const firstEnv = { NPM_SIGNING_PRIVATE_KEY: await generatePkcs8() };
    await fetchWith(firstEnv, `/${packageName}`, token, {
      method: 'PUT',
      body: JSON.stringify(publishDocument(packageName)),
    });
    const manifest = await (
      await fetchWith(firstEnv, `/${packageName}/1.0.0`, token)
    ).json<{
      dist: { integrity: string; signatures: Array<{ keyid: string; sig: string }> };
    }>();
    const secondEnv = { NPM_SIGNING_PRIVATE_KEY: await generatePkcs8() };
    const rotated = await (
      await fetchWith(secondEnv, '/-/npm/v1/keys', token)
    ).json<{ keys: Array<{ keyid: string; key: string }> }>();
    const signature = manifest.dist.signatures[0]!;
    const oldKey = rotated.keys.find((key) => key.keyid === signature.keyid)!;
    expect(rotated.keys).toHaveLength(2);
    const retainedCount = await testEnv.DB.prepare(
      'SELECT count(*) AS count FROM npm_registry_signing_keys',
    ).first<{
      count: number;
    }>();
    expect(retainedCount?.count).toBe(1); // Reading configured keys never writes D1.
    await runRegistry({ ...testEnv, ...secondEnv }, runNpmCleanup());
    expect(
      verify(
        'sha256',
        new TextEncoder().encode(`${packageName}@1.0.0:${manifest.dist.integrity}`),
        createPublicKey(`-----BEGIN PUBLIC KEY-----\n${oldKey.key}\n-----END PUBLIC KEY-----`),
        decodeBase64(signature.sig),
      ),
    ).toBe(true);
    const disabled = await (
      await fetchWith({}, '/-/npm/v1/keys', token)
    ).json<{ keys: Array<unknown> }>();
    expect(disabled.keys).toHaveLength(2);
  });

  it('changes the packument revision atomically when cleanup adds signatures', async () => {
    const token = await seedToken();
    const packageName = `etag-signed-${crypto.randomUUID()}`;
    await fetchWith({}, `/${packageName}`, token, {
      method: 'PUT',
      body: JSON.stringify(publishDocument(packageName)),
    });
    const before = await fetchWith({}, `/${packageName}`, token);
    const etag = before.headers.get('etag')!;
    const body = await before.json<{ _rev: string }>();
    const signingEnv = { ...testEnv, NPM_SIGNING_PRIVATE_KEY: await generatePkcs8() };
    await runRegistry(signingEnv, runNpmCleanup());
    const after = await fetchApi(
      { ...signingEnv, REGISTRY_REQUIRE_AUTH: 'false' },
      new Request(`http://localhost/${packageName}`, {
        headers: { Authorization: `Bearer ${token}`, 'If-None-Match': etag },
      }),
    );
    expect(after.status).toBe(200);
    const updated = await after.json<{
      _rev: string;
      versions: Record<string, { dist: { signatures: Array<unknown> } }>;
    }>();
    expect(updated._rev).not.toBe(body._rev);
    expect(updated.versions['1.0.0']!.dist.signatures).toHaveLength(1);
    expect(after.headers.get('etag')).not.toBe(etag);
  });

  it('backfills signatures for versions published before signing was configured', async () => {
    const token = await seedToken();
    const packageName = `unsigned-${crypto.randomUUID()}`;
    await fetchWith({}, `/${packageName}`, token, {
      method: 'PUT',
      body: JSON.stringify(publishDocument(packageName)),
    });

    const signingEnv = { ...testEnv, NPM_SIGNING_PRIVATE_KEY: await generatePkcs8() };
    const result = await runRegistry(signingEnv, runNpmCleanup());
    const manifest = await (
      await fetchWith(signingEnv, `/${packageName}/1.0.0`, token)
    ).json<{
      dist: { signatures?: Array<unknown> };
    }>();

    expect(result.signedVersions).toBeGreaterThan(0);
    expect(manifest.dist.signatures).toHaveLength(1);
  });

  it('rejects forged SHA256 keyids from earlier upstreams and strips undocumented fields', async () => {
    await testEnv.DB.prepare('UPDATE npm_passthrough_settings SET enabled = 1 WHERE id = ?')
      .bind('default')
      .run();
    await testEnv.DB.prepare('DELETE FROM npm_upstream_registries WHERE id = ?')
      .bind('shadow-upstream')
      .run();
    // Ordered ahead of npmjs (sort_order = 1 vs 100).
    await insertUpstreamRegistry('shadow-upstream', 'https://shadow.example.com/', 1, 1);
    const realKey = await validKeyFor('real-npmjs');
    const forgedKey = {
      expires: null,
      keyid: realKey.keyid, // Attempts to shadow realKey with mismatched SPKI bytes!
      keytype: 'ecdsa-sha2-nistp256',
      scheme: 'ecdsa-sha2-nistp256',
      key: btoa('attacker-spki-bytes'),
      injected: 'should-not-pass',
    };
    const validWithExtra = {
      ...(await validKeyFor('shadow-valid')),
      extraUnknown: 'strip-me',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (request, init) => {
        const { host } = new URL(new Request(request, init).url);
        return host === 'shadow.example.com'
          ? Response.json({ keys: [forgedKey, validWithExtra] })
          : Response.json({ keys: [realKey] });
      }),
    );
    try {
      const token = await seedToken();
      const body = await (
        await fetchWith({}, '/-/npm/v1/keys', token)
      ).json<{
        keys: Array<{
          keyid: string;
          key: string;
          keytype?: string;
          scheme?: string;
          expires?: string | null;
          extraUnknown?: string;
        }>;
      }>();
      // The legitimate realKey from the later upstream must win because the forged entry was dropped.
      const matchedReal = body.keys.find((entry) => entry.keyid === realKey.keyid);
      expect(matchedReal).toEqual(realKey);
      const matchedShadow = body.keys.find((entry) => entry.keyid === validWithExtra.keyid);
      expect(matchedShadow).toBeDefined();
      expect(matchedShadow).not.toHaveProperty('extraUnknown');
    } finally {
      await testEnv.DB.prepare('DELETE FROM npm_upstream_registries WHERE id = ?')
        .bind('shadow-upstream')
        .run();
    }
  });

  it('keeps serving the cached keys when the upstream sends a document without keys', async () => {
    await testEnv.DB.prepare('UPDATE npm_passthrough_settings SET enabled = 1 WHERE id = ?')
      .bind('default')
      .run();
    await testEnv.DB.prepare('UPDATE npm_upstream_registries SET url = ? WHERE id = ?')
      .bind(`https://${crypto.randomUUID()}.example.com/`, 'npmjs')
      .run();
    const key = await validKeyFor('cached');
    const token = await seedToken();
    /**
     * Requests the keys while the upstream answers with one body.
     */
    const keysWhileUpstreamSends = async (body: Schema.Json) => {
      vi.stubGlobal(
        'fetch',
        vi.fn<typeof fetch>(async () => Response.json(body)),
      );
      const response = await fetchWith({}, '/-/npm/v1/keys', token);
      return { status: response.status, body: await response.json() };
    };
    try {
      const expected = { status: 200, body: { keys: [key] } };
      expect(await keysWhileUpstreamSends({ keys: [key] })).toEqual(expected);
      expect(await keysWhileUpstreamSends({ error: 'rate limited' })).toEqual(expected);
      expect(await keysWhileUpstreamSends({ keys: 'none' })).toEqual(expected);
    } finally {
      await testEnv.DB.prepare('UPDATE npm_upstream_registries SET url = ? WHERE id = ?')
        .bind('https://registry.npmjs.org/', 'npmjs')
        .run();
    }
  });

  it('does not serve cached keys from an old upstream URL after url changes in place', async () => {
    await testEnv.DB.prepare('UPDATE npm_passthrough_settings SET enabled = 1 WHERE id = ?')
      .bind('default')
      .run();
    const id = `rotate-url-${crypto.randomUUID()}`;
    await testEnv.DB.prepare('UPDATE npm_upstream_registries SET enabled = 0 WHERE id = ?')
      .bind('npmjs')
      .run();
    await insertUpstreamRegistry(id, 'https://old-keys.example.com/', 1, 1);
    const oldKey = await validKeyFor('old-upstream');
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (request, init) => {
        const { host } = new URL(new Request(request, init).url);
        if (host === 'old-keys.example.com') {
          return Response.json({ keys: [oldKey] });
        }

        return new Response('unavailable', { status: 503 });
      }),
    );
    try {
      const token = await seedToken();
      const first = await fetchWith({}, '/-/npm/v1/keys', token);
      expect(first.status).toBe(200);
      await expect(first.json()).resolves.toEqual({ keys: [oldKey] });

      // Admin updates upstream URL in place under the same id; new upstream fails.
      await testEnv.DB.prepare('UPDATE npm_upstream_registries SET url = ? WHERE id = ?')
        .bind('https://new-keys.example.com/', id)
        .run();
      const second = await fetchWith({}, '/-/npm/v1/keys', token);
      expect(second.status).toBe(404);
    } finally {
      await testEnv.DB.prepare('DELETE FROM npm_upstream_registries WHERE id = ?').bind(id).run();
      await testEnv.DB.prepare('UPDATE npm_upstream_registries SET enabled = 1 WHERE id = ?')
        .bind('npmjs')
        .run();
    }
  });
});

/**
 * Generates a PKCS#8 P-256 key as base64.
 */
async function generatePkcs8(): Promise<string> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  if (!('privateKey' in pair)) {
    throw new Error('Expected ECDSA CryptoKeyPair');
  }

  const exported = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
  if (!isArrayBuffer(exported)) {
    throw new Error('Expected PKCS#8 ArrayBuffer');
  }

  const pkcs8 = new Uint8Array(exported);
  return btoa(String.fromCharCode(...pkcs8));
}

/**
 * Fetches through the app with env overrides and registry auth disabled.
 */
function fetchWith(
  overrides: Partial<Env>,
  path: string,
  token: string,
  init: RequestInit = {},
): Promise<Response> {
  return fetchApi(
    { ...testEnv, REGISTRY_REQUIRE_AUTH: 'false', ...overrides },
    new Request(`http://localhost${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    }),
  );
}

/**
 * Seeds an admin token.
 */
async function seedToken(): Promise<string> {
  const id = crypto.randomUUID();
  const secret = `fnt_${id.replaceAll('-', '')}`;
  const tokenId = `token-${id}`;
  const ownerUserId = await seedRegistryTokenOwner(testEnv, tokenId);
  await testEnv.DB.prepare(
    `INSERT INTO npm_tokens (id, name, token_prefix, token_hash, token_mask, owner_user_id, kind, can_publish)
     VALUES (?, 'signing', ?, ?, ?, ?, 'admin', 1)`,
  )
    .bind(
      tokenId,
      tokenPrefixForSecret(secret),
      await hashTokenSecret(secret),
      maskTokenSecret(secret),
      ownerUserId,
    )
    .run();
  return secret;
}

/**
 * Minimal npm publish document.
 */
function publishDocument(packageName: string) {
  const bytes = packageArchive(packageName, '1.0.0');
  return {
    _id: packageName,
    name: packageName,
    'dist-tags': { latest: '1.0.0' },
    versions: { '1.0.0': { name: packageName, version: '1.0.0' } },
    _attachments: {
      [`${packageName}-1.0.0.tgz`]: {
        content_type: 'application/octet-stream',
        data: btoa(String.fromCharCode(...bytes)),
        length: bytes.byteLength,
      },
    },
  };
}
