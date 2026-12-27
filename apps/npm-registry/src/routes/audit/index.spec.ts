import { hashTokenSecret, maskTokenSecret, tokenPrefixForSecret } from '@tarlane/credentials';
import { applyD1Migrations } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { testEnv } from '../../test/env.ts';
import { fetchWithRegistryAuthRequired, seedRegistryTokenOwner } from '../../test/registry-auth.ts';

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await testEnv.DB.prepare('UPDATE npm_passthrough_settings SET enabled = 0 WHERE id = ?')
    .bind('default')
    .run();
});

describe('audit compatibility routes', () => {
  it('forwards only public names in gzip bulk advisory lookups', async () => {
    const token = await seedToken();
    await testEnv.DB.prepare('UPDATE npm_passthrough_settings SET enabled = 1 WHERE id = ?')
      .bind('default')
      .run();
    await testEnv.DB.prepare(
      "INSERT INTO npm_packages (name, normalized_name, scope, visibility) VALUES ('internal-lib', 'internal-lib', NULL, 'private')",
    ).run();
    await testEnv.DB.prepare(
      `INSERT INTO npm_upstream_registries (id, name, url, enabled, sort_order, scopes_json)
       VALUES ('dedicated', 'Dedicated', 'https://dedicated.example/', 1, 1, '["@dedicated"]'),
              ('inactive', 'Inactive', 'https://inactive.example/', 0, 2, '["@reserved"]')`,
    ).run();
    const upstreamFetch = vi.fn<typeof fetch>(async (request, init) => {
      const upstreamRequest = request instanceof Request ? request : new Request(request, init);
      expect(new URL(upstreamRequest.url).pathname).toBe('/-/npm/v1/security/advisories/bulk');
      await expect(upstreamRequest.json()).resolves.toEqual({ lodash: ['4.17.20'] });
      return Response.json({ lodash: [{ id: 1, severity: 'high' }] });
    });
    vi.stubGlobal('fetch', upstreamFetch);
    const payload = new Blob([
      JSON.stringify({
        lodash: ['4.17.20'],
        'internal-lib': ['1.0.0'],
        '@dedicated/widget': ['1.0.0'],
        '@reserved/widget': ['1.0.0'],
      }),
    ])
      .stream()
      .pipeThrough(new CompressionStream('gzip'));
    const response = await exports.default.fetch(
      'http://localhost/-/npm/v1/security/advisories/bulk',
      {
        method: 'POST',
        body: await new Response(payload).arrayBuffer(),
        headers: {
          ...authHeaders(token),
          'Content-Type': 'application/json',
          'Content-Encoding': 'gzip',
        },
      },
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ lodash: [{ id: 1, severity: 'high' }] });
    expect(upstreamFetch).toHaveBeenCalledTimes(1);
  });

  it('rejects gzip bulk advisory bodies that decompress past the audit limit', async () => {
    const token = await seedToken();
    await testEnv.DB.prepare('UPDATE npm_passthrough_settings SET enabled = 1 WHERE id = ?')
      .bind('default')
      .run();
    const upstreamFetch = vi.fn<typeof fetch>(async () => Response.json({}));
    vi.stubGlobal('fetch', upstreamFetch);
    const bomb = new Blob([`{"lodash":["${'1'.repeat(11 * 1024 * 1024)}"]}`])
      .stream()
      .pipeThrough(new CompressionStream('gzip'));
    const compressed = await new Response(bomb).arrayBuffer();
    expect(compressed.byteLength).toBeLessThan(1024 * 1024);

    const response = await exports.default.fetch(
      'http://localhost/-/npm/v1/security/advisories/bulk',
      {
        method: 'POST',
        body: compressed,
        headers: {
          ...authHeaders(token),
          'Content-Type': 'application/json',
          'Content-Encoding': 'gzip',
        },
      },
    );
    expect(response.status).toBe(413);
    expect(upstreamFetch).not.toHaveBeenCalled();
  });

  it.each([
    ['HTML', '<html>maintenance</html>'],
    ['an empty body', ''],
    ['a JSON array', '[]'],
  ])('answers 502 when the upstream sends %s with status 200', async (_label, body) => {
    const token = await seedToken();
    await testEnv.DB.prepare('UPDATE npm_passthrough_settings SET enabled = 1 WHERE id = ?')
      .bind('default')
      .run();
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => new Response(body)),
    );
    const response = await exports.default.fetch(
      'http://localhost/-/npm/v1/security/advisories/bulk',
      {
        method: 'POST',
        body: '{"lodash":["4.17.20"]}',
        headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
      },
    );
    expect(response.status).toBe(502);
    expect(response.headers.get('Content-Type')).toContain('application/json');
  });

  it('requires authentication', async () => {
    const response = await exports.default.fetch(
      'http://localhost/-/npm/v1/security/advisories/bulk',
      {
        method: 'POST',
        body: '{}',
        headers: {
          'Content-Type': 'application/json',
        },
      },
    );
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ code: 'E_AUTH_REQUIRED' });
  });

  it('returns not implemented for bulk advisory reports', async () => {
    const token = await seedToken();
    const response = await exports.default.fetch(
      'http://localhost/-/npm/v1/security/advisories/bulk',
      {
        method: 'POST',
        body: '{}',
        headers: {
          ...authHeaders(token),
          'Content-Type': 'application/json',
        },
      },
    );
    expect(response.status).toBe(501);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Vary')).toBe('Authorization');
    await expect(response.json()).resolves.toMatchObject({ code: 'E_AUDIT_NOT_IMPLEMENTED' });
  });

  it('returns not implemented for quick audit reports', async () => {
    const token = await seedToken();
    const response = await exports.default.fetch(
      'http://localhost/-/npm/v1/security/audits/quick',
      {
        method: 'POST',
        body: '{}',
        headers: {
          ...authHeaders(token),
          'Content-Type': 'application/json',
        },
      },
    );
    expect(response.status).toBe(501);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Vary')).toBe('Authorization');
    await expect(response.json()).resolves.toMatchObject({ code: 'E_AUDIT_NOT_IMPLEMENTED' });
  });

  it('returns not implemented before reading audit payloads', async () => {
    const token = await seedToken();
    const response = await exports.default.fetch(
      'http://localhost/-/npm/v1/security/advisories/bulk',
      {
        method: 'POST',
        body: '{}',
        headers: {
          ...authHeaders(token),
          'Content-Type': 'application/json',
          'Content-Length': '200000000',
        },
      },
    );
    expect(response.status).toBe(501);
    await expect(response.json()).resolves.toMatchObject({ code: 'E_AUDIT_NOT_IMPLEMENTED' });
  });

  it('continues to require a valid registry bearer token when registry auth is enabled', async () => {
    const token = await seedToken();

    const unauthenticated = await fetchWithRegistryAuthRequired(
      testEnv,
      '/-/npm/v1/security/advisories/bulk',
      {
        method: 'POST',
        body: '{}',
        headers: { 'Content-Type': 'application/json' },
      },
    );
    const authenticated = await fetchWithRegistryAuthRequired(
      testEnv,
      '/-/npm/v1/security/advisories/bulk',
      {
        method: 'POST',
        body: '{}',
        headers: {
          ...authHeaders(token),
          'Content-Type': 'application/json',
        },
      },
    );

    expect(unauthenticated.status).toBe(401);
    await expect(unauthenticated.json()).resolves.toMatchObject({ code: 'E_AUTH_REQUIRED' });
    expect(authenticated.status).toBe(501);
    await expect(authenticated.json()).resolves.toMatchObject({ code: 'E_AUDIT_NOT_IMPLEMENTED' });
  });

  it('requires canRead on the token and validates version arrays before local filtering', async () => {
    await testEnv.DB.prepare('UPDATE npm_passthrough_settings SET enabled = 1 WHERE id = ?')
      .bind('default')
      .run();
    await testEnv.DB.prepare(
      "INSERT OR IGNORE INTO npm_packages (name, normalized_name, scope, visibility) VALUES ('secret-pkg', 'secret-pkg', NULL, 'private')",
    ).run();
    const upstreamFetch = vi.fn<typeof fetch>(async () => Response.json({}));
    vi.stubGlobal('fetch', upstreamFetch);

    // Publish-only token (can_read = 0) is rejected with 403.
    const noReadId = crypto.randomUUID();
    const noReadSecret = `fnt_${noReadId.replaceAll('-', '')}`;
    const noReadTokenId = `token-${noReadId}`;
    const ownerUserId = await seedRegistryTokenOwner(testEnv, noReadTokenId);
    await testEnv.DB.prepare(
      `INSERT INTO npm_tokens (id, name, token_prefix, token_hash, token_mask, owner_user_id, kind, can_read, can_publish)
       VALUES (?, ?, ?, ?, ?, ?, 'automation', 0, 1)`,
    )
      .bind(
        noReadTokenId,
        noReadTokenId,
        tokenPrefixForSecret(noReadSecret),
        await hashTokenSecret(noReadSecret),
        maskTokenSecret(noReadSecret),
        ownerUserId,
      )
      .run();
    const forbidden = await exports.default.fetch(
      'http://localhost/-/npm/v1/security/advisories/bulk',
      {
        method: 'POST',
        body: JSON.stringify({ lodash: ['4.17.20'] }),
        headers: { ...authHeaders(noReadSecret), 'Content-Type': 'application/json' },
      },
    );
    expect(forbidden.status).toBe(403);
    expect(upstreamFetch).not.toHaveBeenCalled();

    // Malformed values return identical 400 for existing private packages and missing packages.
    const token = await seedToken();
    const malformedBodies = [
      JSON.stringify({ 'secret-pkg': 'invalid' }),
      JSON.stringify({ 'nonexistent-pkg-xyz': 'invalid' }),
      JSON.stringify({ 'secret-pkg': ['not-a-semver'] }),
      JSON.stringify({ 'secret-pkg': [] }),
    ];
    const malformedResponses = await Promise.all(
      malformedBodies.map(async (body) => {
        const response = await exports.default.fetch(
          'http://localhost/-/npm/v1/security/advisories/bulk',
          {
            method: 'POST',
            body,
            headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
          },
        );
        return { status: response.status, json: await response.json() };
      }),
    );
    for (const result of malformedResponses) {
      expect(result.status).toBe(400);
      expect(result.json).toMatchObject({ code: 'E_AUDIT_INVALID' });
    }

    expect(upstreamFetch).not.toHaveBeenCalled();
  });

  it('rejects deeply nested JSON, excessive packages/scopes, and gzip bodies over 1 MiB', async () => {
    const token = await seedToken();
    await testEnv.DB.prepare('UPDATE npm_passthrough_settings SET enabled = 1 WHERE id = ?')
      .bind('default')
      .run();
    const upstreamFetch = vi.fn<typeof fetch>(async () => Response.json({}));
    vi.stubGlobal('fetch', upstreamFetch);

    // Deeply nested JSON rejected before parsing.
    const nested = await exports.default.fetch(
      'http://localhost/-/npm/v1/security/advisories/bulk',
      {
        method: 'POST',
        body: `{"a":${'['.repeat(50)}${']'.repeat(50)}}`,
        headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
      },
    );
    expect(nested.status).toBe(400);

    // Exceeding distinct scope cap (> 500 scopes) rejected before DB lookups.
    const manyScopes = Object.fromEntries(
      Array.from({ length: 505 }, (_, i) => [`@s${i}/pkg`, ['1.0.0']]),
    );
    const tooManyScopes = await exports.default.fetch(
      'http://localhost/-/npm/v1/security/advisories/bulk',
      {
        method: 'POST',
        body: JSON.stringify(manyScopes),
        headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
      },
    );
    expect(tooManyScopes.status).toBe(400);

    // Gzipped 1.5 MiB body exceeds the lowered 1 MiB decompressed cap.
    const big = new Blob([`{"lodash":["${'1'.repeat(1536 * 1024)}"]}`])
      .stream()
      .pipeThrough(new CompressionStream('gzip'));
    const tooLarge = await exports.default.fetch(
      'http://localhost/-/npm/v1/security/advisories/bulk',
      {
        method: 'POST',
        body: await new Response(big).arrayBuffer(),
        headers: {
          ...authHeaders(token),
          'Content-Type': 'application/json',
          'Content-Encoding': 'gzip',
        },
      },
    );
    expect(tooLarge.status).toBe(413);
    expect(upstreamFetch).not.toHaveBeenCalled();
  });

  it('forwards payloads up to the package and version caps and rejects one more of either', async () => {
    const token = await seedToken();
    await testEnv.DB.prepare('UPDATE npm_passthrough_settings SET enabled = 1 WHERE id = ?')
      .bind('default')
      .run();
    const forwarded: Array<{ packages: number; versions: number }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (request, init) => {
        const upstreamRequest = request instanceof Request ? request : new Request(request, init);
        const body = await upstreamRequest.json<Record<string, Array<string>>>();
        forwarded.push({
          packages: Object.keys(body).length,
          versions: Object.values(body).flat().length,
        });
        return Response.json({});
      }),
    );
    // Spreads the versions evenly over the packages.
    const lookup = async (packageCount: number, versionCount: number) => {
      const payload = Object.fromEntries(
        Array.from({ length: packageCount }, (_, index) => [
          `bulk-audit-${index}`,
          Array.from(
            {
              length:
                Math.floor(versionCount / packageCount) +
                (index < versionCount % packageCount ? 1 : 0),
            },
            (__, patch) => `1.0.${patch}`,
          ),
        ]),
      );
      const response = await exports.default.fetch(
        'http://localhost/-/npm/v1/security/advisories/bulk',
        {
          method: 'POST',
          body: JSON.stringify(payload),
          headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
        },
      );
      return response.status;
    };
    expect(await lookup(2000, 4000)).toBe(200);
    expect(await lookup(2000, 5000)).toBe(200);
    expect(forwarded).toEqual([
      { packages: 2000, versions: 4000 },
      { packages: 2000, versions: 5000 },
    ]);

    expect(await lookup(2000, 5001)).toBe(400);
    expect(await lookup(100, 5001)).toBe(400);
    expect(await lookup(2001, 2001)).toBe(400);
    expect(forwarded).toHaveLength(2);
  });
});

async function seedToken(): Promise<string> {
  const id = crypto.randomUUID();
  const token = `fnt_${id.replaceAll('-', '')}`;
  const tokenId = `token-${id}`;
  const ownerUserId = await seedRegistryTokenOwner(testEnv, tokenId);
  await testEnv.DB.prepare(
    `
      INSERT INTO npm_tokens (id, name, token_prefix, token_hash, token_mask, owner_user_id, kind)
      VALUES (?, ?, ?, ?, ?, ?, 'admin')
    `,
  )
    .bind(
      tokenId,
      tokenId,
      tokenPrefixForSecret(token),
      await hashTokenSecret(token),
      maskTokenSecret(token),
      ownerUserId,
    )
    .run();

  return token;
}

function authHeaders(token: string) {
  return {
    Authorization: `Bearer ${token}`,
  };
}
