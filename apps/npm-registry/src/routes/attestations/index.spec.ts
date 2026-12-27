import { applyD1Migrations } from 'cloudflare:test';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { testEnv } from '../../test/env.ts';
import { fetchApi } from '../../test/fetch-api.ts';
import { get, publishDocument, put, seedToken } from '../../test/npm-fixtures.ts';

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await testEnv.DB.prepare('UPDATE npm_passthrough_settings SET enabled = 0 WHERE id = ?')
    .bind('default')
    .run();
});

describe('attestation routes', () => {
  it('serves attestations of passthrough packages from the upstream', async () => {
    await testEnv.DB.prepare('UPDATE npm_passthrough_settings SET enabled = 1 WHERE id = ?')
      .bind('default')
      .run();
    const upstream = vi.fn<typeof fetch>(async (input) => {
      const pathname = new URL(input instanceof Request ? input.url : String(input)).pathname;
      if (pathname === '/-/npm/v1/attestations/left-pad%401.3.0') {
        return Response.json({
          attestations: [{ predicateType: 'https://slsa.dev/provenance/v1', bundle: {} }],
        });
      }

      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', upstream);
    const admin = await seedToken('attestations-upstream');
    const response = await get(
      admin,
      `/-/npm/v1/attestations/${encodeURIComponent('left-pad@1.3.0')}`,
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      attestations: [{ predicateType: 'https://slsa.dev/provenance/v1' }],
    });
  });

  it('serves uploaded provenance explicitly without advertising npm verification', async () => {
    const admin = await seedToken('attestations');
    const packageName = `attested-${crypto.randomUUID()}`;
    const document = publishDocument(packageName, '1.0.0');
    const attachment = Object.values(document._attachments as Record<string, { data: string }>)[0];
    const tarball = Uint8Array.from(atob(attachment?.data ?? ''), (char) => char.charCodeAt(0));
    const bundle = await provenanceBundle(packageName, '1.0.0', tarball);
    document._attachments[`${packageName}-1.0.0.sigstore`] = {
      content_type: bundle.mediaType,
      data: JSON.stringify(bundle),
      length: JSON.stringify(bundle).length,
    };

    const published = await put(admin, packageName, document);
    const manifest = await (
      await get(admin, `/${packageName}/1.0.0`)
    ).json<{
      dist: { attestations?: unknown };
    }>();
    const attestationsPath = `/-/npm/v1/attestations/${encodeURIComponent(`${packageName}@1.0.0`)}`;
    const attestations = await get(admin, attestationsPath);
    const missing = await get(
      admin,
      `/-/npm/v1/attestations/${encodeURIComponent(`${packageName}@9.9.9`)}`,
    );

    expect(published.status).toBe(200);
    expect(manifest.dist.attestations).toBeUndefined();
    await expect(attestations.json()).resolves.toEqual({
      attestations: [{ predicateType: 'https://slsa.dev/provenance/v1', bundle }],
    });
    expect(missing.status).toBe(404);
  });

  it('treats an unreadable stored provenance bundle as missing instead of failing', async () => {
    const admin = await seedToken('attestations-corrupt');
    const packageName = `attested-corrupt-${crypto.randomUUID()}`;
    const document = publishDocument(packageName, '1.0.0');
    const attachment = Object.values(document._attachments as Record<string, { data: string }>)[0];
    const tarball = Uint8Array.from(atob(attachment?.data ?? ''), (char) => char.charCodeAt(0));
    const bundle = await provenanceBundle(packageName, '1.0.0', tarball);
    document._attachments[`${packageName}-1.0.0.sigstore`] = {
      content_type: bundle.mediaType,
      data: JSON.stringify(bundle),
      length: JSON.stringify(bundle).length,
    };
    expect((await put(admin, packageName, document)).status).toBe(200);
    const row = await testEnv.DB.prepare(
      "SELECT r2_key AS r2Key FROM npm_attachments WHERE package_name = ? AND kind = 'provenance'",
    )
      .bind(packageName)
      .first<{ r2Key: string }>();
    await testEnv.BUCKET.put(row?.r2Key ?? '', 'not json');

    const response = await get(
      admin,
      `/-/npm/v1/attestations/${encodeURIComponent(`${packageName}@1.0.0`)}`,
    );
    expect(response.status).toBe(404);
  });

  it('uses hide-mode not-found wording matching private packages to prevent existence oracles', async () => {
    const admin = await seedToken('attestations-hide');
    const hidden = `attested-hidden-${crypto.randomUUID()}`;
    const missing = `attested-missing-${crypto.randomUUID()}`;
    await put(admin, hidden, { ...publishDocument(hidden, '1.0.0'), access: 'restricted' });

    const hiddenResponse = await fetchApi(
      { ...testEnv, REGISTRY_REQUIRE_AUTH: 'false' },
      new Request(
        `http://localhost/-/npm/v1/attestations/${encodeURIComponent(`${hidden}@1.0.0`)}`,
      ),
    );
    const missingResponse = await fetchApi(
      { ...testEnv, REGISTRY_REQUIRE_AUTH: 'false' },
      new Request(
        `http://localhost/-/npm/v1/attestations/${encodeURIComponent(`${missing}@1.0.0`)}`,
      ),
    );
    expect(hiddenResponse.status).toBe(404);
    expect(missingResponse.status).toBe(404);
    await expect(missingResponse.json()).resolves.toEqual(await hiddenResponse.json());

    const revealedResponse = await fetchApi(
      { ...testEnv, REGISTRY_REQUIRE_AUTH: 'false', PRIVATE_NOT_FOUND_MODE: 'reveal' },
      new Request(
        `http://localhost/-/npm/v1/attestations/${encodeURIComponent(`${missing}@1.0.0`)}`,
      ),
    );
    expect(revealedResponse.status).toBe(404);
    await expect(revealedResponse.json()).resolves.toMatchObject({
      reason: 'attestations not found',
    });
  });

  it('honors upstream onError=stop and validates upstream attestation response JSON', async () => {
    await testEnv.DB.prepare('UPDATE npm_passthrough_settings SET enabled = 1 WHERE id = ?')
      .bind('default')
      .run();
    await testEnv.DB.prepare(
      `INSERT INTO npm_upstream_registries (id, name, url, enabled, sort_order, request_timeout_ms, on_error, scopes_json)
       VALUES ('primary-stop', 'Primary', 'https://primary-att.example.com/', 1, 1, 5000, 'stop', '[]')`,
    ).run();
    const calledHosts: Array<string> = [];
    let mode: 'error' | 'html' | 'shape' = 'error';
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const host = new URL(input instanceof Request ? input.url : String(input)).host;
        calledHosts.push(host);
        if (host === 'primary-att.example.com') {
          if (mode === 'html') {
            return new Response('<html>not json</html>', { status: 200 });
          }

          if (mode === 'shape') {
            return Response.json({ wrong: 'shape' });
          }

          return new Response('upstream error', { status: 500 });
        }

        return Response.json({
          attestations: [{ predicateType: 'https://slsa.dev/provenance/v1', bundle: {} }],
        });
      }),
    );
    try {
      const admin = await seedToken('attestations-stop');
      const onError500 = await get(
        admin,
        `/-/npm/v1/attestations/${encodeURIComponent('left-pad@1.3.0')}`,
      );
      expect(onError500.status).toBe(502);
      expect(calledHosts).toEqual(['primary-att.example.com']);

      calledHosts.length = 0;
      mode = 'html';
      const onBadBody = await get(
        admin,
        `/-/npm/v1/attestations/${encodeURIComponent('left-pad@1.3.0')}`,
      );
      expect(onBadBody.status).toBe(502);
      expect(calledHosts).toEqual(['primary-att.example.com']);

      calledHosts.length = 0;
      mode = 'shape';
      const onWrongShape = await get(
        admin,
        `/-/npm/v1/attestations/${encodeURIComponent('left-pad@1.3.0')}`,
      );
      expect(onWrongShape.status).toBe(502);
      expect(calledHosts).toEqual(['primary-att.example.com']);
    } finally {
      await testEnv.DB.prepare('DELETE FROM npm_upstream_registries WHERE id = ?')
        .bind('primary-stop')
        .run();
    }
  });
});

/**
 * Builds a Sigstore bundle whose subject is the given tarball.
 */
async function provenanceBundle(packageName: string, version: string, tarball: Uint8Array) {
  const sha512 = [...new Uint8Array(await crypto.subtle.digest('SHA-512', tarball))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  const statement = {
    _type: 'https://in-toto.io/Statement/v1',
    subject: [{ name: `pkg:npm/${packageName}@${version}`, digest: { sha512 } }],
    predicateType: 'https://slsa.dev/provenance/v1',
    predicate: {},
  };
  return {
    mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json',
    verificationMaterial: {},
    dsseEnvelope: {
      payload: btoa(JSON.stringify(statement)),
      payloadType: 'application/vnd.in-toto+json',
      signatures: [{ sig: 'c2ln', keyid: '' }],
    },
  };
}
