import { parseManifestPayload } from '@tarlane/oci';
import { beforeAll, describe, expect, it } from 'vitest';

import type { Env } from './env.ts';

import { isRequestAllowedByCidr } from './auth/credentials.ts';
import { runDockerCleanup } from './storage/cleanup/index.ts';
import { recordBlob } from './storage/objects/blobs.ts';
import { dockerBlobKey, dockerManifestKey } from './storage/objects/keys.ts';
import { MAX_UPLOAD_CHUNKS, MAX_UPLOAD_CHUNKS_JSON_BYTES } from './storage/uploads/index.ts';
import { afterD1Statement } from './test/d1-spy.ts';
import {
  applyDockerTestMigrations,
  dockerBearerHeader,
  fetchDocker,
  seedDockerCredential,
  seedRepositoryGrant,
  testEnv,
} from './test/docker-auth.ts';
import { runDocker } from './test/run.ts';

/**
 * Name of a repository that must never appear in an unauthorized response.
 */
const SECRET_REPOSITORY = 'secret/private-app';

/**
 * Digest of the manifest media type used by the push tests.
 */
const MANIFEST_TYPE = 'application/vnd.oci.image.manifest.v1+json';

/**
 * Spellings of the catalog and other `/v2` routes that decode to a different path than the one the
 * gate sees. None may reach a handler.
 */
const ESCAPED_PATHS = [
  '/%762/_catalog',
  '/%762/_catalog'.replace('%76', '%56'),
  '/v2/_c%61talog',
  '/v2/_c%61talog'.replace('%61', '%41'),
  '/v2/%5Fcatalog',
  '/v2/%5fcatalog',
  '/v2%2F_catalog',
  '/v2%2f_catalog',
  '/v2/_catalog%2F',
  '/v2/_c%2561talog',
  '/%2576%32/_catalog',
  '/v2/%2e%2e%2f_catalog',
  '/v2/x/%2e%2e/_catalog'.replace('%2e%2e', '%252e%252e'),
  '/v2/%5C_catalog',
  '/v2/team/api/tags/l%69st',
  '/v2/te%61m/api/tags/list',
  '/v2/team%2Fapi/tags/list',
];

describe('Docker path canonicalization (catalog bypass)', () => {
  beforeAll(async () => {
    await applyDockerTestMigrations();
    await seedRepository(SECRET_REPOSITORY);
  });

  it.each(ESCAPED_PATHS)('does not serve %s anonymously', async (path) => {
    const response = await fetchDocker(path);
    const text = await response.text();

    expect(response.status).not.toBe(200);
    expect(text).not.toContain(SECRET_REPOSITORY);
    expect(response.status).toBe(404);
  });

  it.each(ESCAPED_PATHS)('does not serve %s to a bearer without catalog scope', async (path) => {
    const credential = await seedDockerCredential(`canonical-${crypto.randomUUID()}`, {
      scopes: [{ action: 'pull', target: 'other/x' }],
    });
    const headers = await dockerBearerHeader(credential, ['repository:other/x:pull']);
    const response = await fetchDocker(path, { headers });
    const text = await response.text();

    expect(response.status).toBe(404);
    expect(text).not.toContain(SECRET_REPOSITORY);
  });

  it('keeps the plain catalog path gated', async () => {
    const credential = await seedDockerCredential('canonical-plain', {
      scopes: [{ action: 'pull', target: 'other/x' }],
    });
    const headers = await dockerBearerHeader(credential, ['repository:other/x:pull']);

    expect((await fetchDocker('/v2/_catalog')).status).toBe(401);
    expect((await fetchDocker('/v2/_catalog', { headers })).status).toBe(403);
    // A dot-segment spelling is normalized by the URL parser before any code
    // reads it, so it is exactly the plain path and gated the same way.
    expect((await fetchDocker('/v2/%2e/_catalog')).status).toBe(401);
    expect((await fetchDocker('/%2e%2e/v2/_catalog')).status).toBe(401);
  });

  it('keeps the unauthenticated challenge and the anonymous version check', async () => {
    const challenge = await fetchDocker('/v2/');
    const anonymous = await fetchDocker('/v2/', {
      headers: { Authorization: `Bearer anonymous-${crypto.randomUUID()}` },
    });

    expect(challenge.status).toBe(401);
    expect(challenge.headers.get('WWW-Authenticate')).toContain('Bearer realm=');
    expect(anonymous.status).toBe(200);
  });

  it('still serves anonymous pulls of a public repository', async () => {
    await seedRepository('public/lib');
    await testEnv.DB.prepare(
      "UPDATE docker_repositories SET visibility = 'public' WHERE name = 'public/lib'",
    ).run();

    const response = await fetchDocker('/v2/public/lib/tags/list');
    expect(response.status).toBe(200);
  });
});

describe('Docker catalog for demoted administrators', () => {
  beforeAll(applyDockerTestMigrations);

  it('stops honoring catalog scope once the owner is no longer an administrator', async () => {
    const credential = await seedDockerCredential('catalog-demoted', {
      scopes: [{ entity: 'registry', action: 'catalog', target: 'catalog' }],
    });
    const headers = await dockerBearerHeader(credential, ['registry:catalog:*']);
    expect((await fetchDocker('/v2/_catalog', { headers })).status).toBe(200);

    await testEnv.DB.prepare("UPDATE users SET role = 'member' WHERE id = ?")
      .bind(credential.ownerUserId)
      .run();

    const denied = await fetchDocker('/v2/_catalog', { headers });
    expect(denied.status).toBe(403);
    await expect(denied.json()).resolves.toMatchObject({ errors: [{ code: 'DENIED' }] });
  });

  it('denies catalog scope on member-owned credentials from the start', async () => {
    const credential = await seedDockerCredential('catalog-member', {
      ownerRole: 'member',
      scopes: [{ entity: 'registry', action: 'catalog', target: 'catalog' }],
    });
    const headers = await dockerBearerHeader(credential, ['registry:catalog:*']);
    expect((await fetchDocker('/v2/_catalog', { headers })).status).toBe(403);
  });
});

describe('Docker upload session ownership', () => {
  beforeAll(applyDockerTestMigrations);

  it('hides a session from other credentials but not from the owner or an administrator', async () => {
    const scopes = [
      { action: 'pull', target: 'team/shared' },
      { action: 'push', target: 'team/shared' },
    ] as const;
    const owner = await seedDockerCredential('upload-owner', {
      ownerRole: 'admin',
      scopes: [...scopes],
    });
    const other = await seedDockerCredential('upload-other', {
      ownerRole: 'admin',
      scopes: [...scopes],
    });
    const member = await seedDockerCredential('upload-member', {
      ownerRole: 'member',
      scopes: [...scopes],
    });
    const scope = ['repository:team/shared:pull,push'];
    const ownerHeaders = await dockerBearerHeader(owner, scope);
    const otherHeaders = await dockerBearerHeader(other, scope);
    const memberHeaders = await dockerBearerHeader(member, scope);
    await seedRepositoryGrant(member.ownerUserId, { repository: 'team/shared' });

    const start = await fetchDocker('/v2/team/shared/blobs/uploads/', {
      method: 'POST',
      headers: ownerHeaders,
    });
    const location = start.headers.get('Location') ?? '';
    expect(start.status).toBe(202);

    const memberResponses = await Promise.all(
      ['GET', 'HEAD', 'PATCH', 'PUT', 'DELETE'].map(async (method) => {
        const url = method === 'PUT' ? `${location}?digest=sha256:${'0'.repeat(64)}` : location;
        const response = await fetchDocker(url, {
          method,
          headers: memberHeaders,
          body: method === 'PATCH' ? 'x' : null,
        });
        return { method, status: response.status };
      }),
    );
    for (const check of memberResponses) {
      expect(check).toEqual({ method: check.method, status: 404 });
    }

    expect((await fetchDocker(location, { method: 'GET', headers: ownerHeaders })).status).toBe(
      204,
    );
    // Unrestricted administrators may manage any session.
    expect((await fetchDocker(location, { method: 'GET', headers: otherHeaders })).status).toBe(
      204,
    );
    expect((await fetchDocker(location, { method: 'DELETE', headers: memberHeaders })).status).toBe(
      404,
    );
    expect((await fetchDocker(location, { method: 'DELETE', headers: ownerHeaders })).status).toBe(
      204,
    );
  });
});

describe('Docker list page caps', () => {
  beforeAll(applyDockerTestMigrations);

  it('clamps tag lists to 1000 per page and links the next page', async () => {
    await seedRepository('caps/tags');
    await seedManifestRow('caps/tags', 1, null);
    await testEnv.DB.prepare(
      `
        WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 1005)
        INSERT INTO docker_tags (repository_name, tag, manifest_digest)
        SELECT 'caps/tags', printf('t%05d', i), ?1 FROM c
      `,
    )
      .bind(digestFor(1))
      .run();
    const credential = await seedDockerCredential('caps-tags', {
      scopes: [{ action: 'pull', target: 'caps/tags' }],
    });
    const headers = await dockerBearerHeader(credential, ['repository:caps/tags:pull']);
    const unbounded = await fetchDocker('/v2/caps/tags/tags/list', { headers });
    const huge = await fetchDocker('/v2/caps/tags/tags/list?n=999999', { headers });
    const small = await fetchDocker('/v2/caps/tags/tags/list?n=5', { headers });
    const rest = await fetchDocker('/v2/caps/tags/tags/list?last=t01000', { headers });

    const pageBodies = await Promise.all(
      [unbounded, huge].map((response) => response.json<{ tags: Array<string> }>()),
    );
    for (const [index, response] of [unbounded, huge].entries()) {
      expect(response.status).toBe(200);
      expect(response.headers.get('Link')).toBe(
        '</v2/caps/tags/tags/list?n=1000&last=t01000>; rel="next"',
      );
      expect(pageBodies[index]?.tags).toHaveLength(1000);
    }

    expect((await small.json<{ tags: Array<string> }>()).tags).toHaveLength(5);
    expect((await rest.json<{ tags: Array<string> }>()).tags).toHaveLength(5);
  });

  it('clamps catalog pages to 1000 per page and links the next page', async () => {
    await testEnv.DB.prepare(
      `
        WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 1005)
        INSERT OR IGNORE INTO docker_repositories (name, normalized_name)
        SELECT printf('capcat/r%05d', i), printf('capcat/r%05d', i) FROM c
      `,
    ).run();
    const credential = await seedDockerCredential('caps-catalog', {
      scopes: [{ entity: 'registry', action: 'catalog', target: 'catalog' }],
    });
    const headers = await dockerBearerHeader(credential, ['registry:catalog:*']);

    const catalogPages = await Promise.all(
      ['', '?n=50000'].map(async (query) => {
        const response = await fetchDocker(`/v2/_catalog${query}`, { headers });
        const body = await response.json<{ repositories: Array<string> }>();
        return { response, body };
      }),
    );
    for (const { response, body } of catalogPages) {
      expect(response.status).toBe(200);
      expect(body.repositories).toHaveLength(1000);
      expect(response.headers.get('Link')).toContain('rel="next"');
      expect(response.headers.get('Link')).toContain('n=1000');
    }
  });

  it('returns at most 1000 referrers', async () => {
    await seedRepository('caps/refs');
    const subject = digestFor(900_000);
    await testEnv.DB.prepare(
      `
        WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 1005)
        INSERT INTO docker_manifests (repository_name, digest, media_type, size, manifest_json, r2_key)
        SELECT 'caps/refs', 'sha256:' || printf('%064x', i), ?1, 2, '{}', 'docker/manifests/caps/refs/' || i FROM c
      `,
    )
      .bind(MANIFEST_TYPE)
      .run();
    await testEnv.DB.prepare(
      `
        INSERT INTO docker_manifest_descriptors
          (repository_name, manifest_digest, target_kind, target_digest, purpose, position)
        SELECT 'caps/refs', digest, 'manifest', ?1, 'subject', 0 FROM docker_manifests WHERE repository_name = 'caps/refs'
      `,
    )
      .bind(subject)
      .run();
    const credential = await seedDockerCredential('caps-refs', {
      scopes: [{ action: 'pull', target: 'caps/refs' }],
    });
    const headers = await dockerBearerHeader(credential, ['repository:caps/refs:pull']);
    const response = await fetchDocker(`/v2/caps/refs/referrers/${subject}`, { headers });
    expect(response.status).toBe(200);
    expect((await response.json<{ manifests: Array<unknown> }>()).manifests).toHaveLength(1000);
  });
});

describe('Docker manifest descriptor caps', () => {
  beforeAll(applyDockerTestMigrations);

  it('rejects manifests listing more than 1024 layers or index children', () => {
    expect(parseManifestPayload(MANIFEST_TYPE, imageManifestBytes(1024)).descriptors).toHaveLength(
      1025,
    );
    expect(() => parseManifestPayload(MANIFEST_TYPE, imageManifestBytes(1025))).toThrow(
      /maximum is 1024/,
    );
    expect(
      parseManifestPayload('application/vnd.oci.image.index.v1+json', indexManifestBytes(1024))
        .descriptors,
    ).toHaveLength(1024);
    expect(() =>
      parseManifestPayload('application/vnd.oci.image.index.v1+json', indexManifestBytes(1025)),
    ).toThrow(/maximum is 1024/);
  });

  it('answers an oversized manifest with 400 MANIFEST_INVALID and checks many layers in batches', async () => {
    await seedRepository('caps/manifest');
    await testEnv.DB.prepare(
      `
        WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i <= 200)
        INSERT OR IGNORE INTO docker_blobs (digest, size, r2_key)
        SELECT 'sha256:' || printf('%064x', i + 5000), 1, 'docker/blobs/seed/' || i FROM c
      `,
    ).run();
    await testEnv.DB.prepare(
      `
        INSERT OR IGNORE INTO docker_repository_blobs (repository_name, blob_digest)
        SELECT 'caps/manifest', digest FROM docker_blobs WHERE r2_key LIKE 'docker/blobs/seed/%'
      `,
    ).run();
    const credential = await seedDockerCredential('caps-manifest', {
      scopes: [
        { action: 'pull', target: 'caps/manifest' },
        { action: 'push', target: 'caps/manifest' },
      ],
    });
    const headers = {
      ...(await dockerBearerHeader(credential, ['repository:caps/manifest:pull,push'])),
      'Content-Type': MANIFEST_TYPE,
    };
    /**
     * Builds an image manifest with the given layer count.
     */
    const manifest = (count: number) => ({
      schemaVersion: 2,
      mediaType: MANIFEST_TYPE,
      config: {
        mediaType: 'application/vnd.oci.image.config.v1+json',
        digest: digestFor(5001),
        size: 1,
      },
      layers: Array.from({ length: count }, (_, index) => ({
        mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip',
        digest: digestFor(5002 + index),
        size: 1,
      })),
    });
    // Seeded blobs are digestFor(5001..5201), matching `printf('%064x', i + 5000)`.
    const tooMany = await fetchDocker('/v2/caps/manifest/manifests/big', {
      method: 'PUT',
      headers,
      body: JSON.stringify(manifest(1025)),
    });
    expect(tooMany.status).toBe(400);
    await expect(tooMany.json()).resolves.toMatchObject({ errors: [{ code: 'MANIFEST_INVALID' }] });

    // 150 layers span two existence-check chunks and all exist.
    const ok = await fetchDocker('/v2/caps/manifest/manifests/many', {
      method: 'PUT',
      headers,
      body: JSON.stringify(manifest(150)),
    });
    expect(ok.status).toBe(201);

    // One missing layer in the second chunk is still reported.
    const missing = manifest(150);
    missing.layers[120] = {
      mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip',
      size: 1,
      digest: digestFor(999_999),
    };
    const rejected = await fetchDocker('/v2/caps/manifest/manifests/missing', {
      method: 'PUT',
      headers,
      body: JSON.stringify(missing),
    });
    expect(rejected.status).toBe(400);
    await expect(rejected.json()).resolves.toMatchObject({
      errors: [{ code: 'MANIFEST_BLOB_UNKNOWN', detail: [digestFor(999_999)] }],
    });
  });
});

describe('Docker upload chunk cap', () => {
  beforeAll(applyDockerTestMigrations);

  it('refuses a chunk once the session holds the maximum number of chunks', async () => {
    const credential = await seedDockerCredential('chunk-cap', {
      scopes: [
        { action: 'pull', target: 'caps/chunks' },
        { action: 'push', target: 'caps/chunks' },
      ],
    });
    const headers = await dockerBearerHeader(credential, ['repository:caps/chunks:pull,push']);
    const start = await fetchDocker('/v2/caps/chunks/blobs/uploads/', { method: 'POST', headers });
    const location = start.headers.get('Location') ?? '';
    const uploadId = start.headers.get('Docker-Upload-UUID') ?? '';
    const dummy = Array.from({ length: MAX_UPLOAD_CHUNKS - 1 }, (_, index) => ({
      key: `docker/uploads/${uploadId}/data.chunks/${index}`,
      offset: 0,
      size: 0,
    }));
    await testEnv.DB.prepare('UPDATE docker_uploads SET r2_chunks_json = ? WHERE id = ?')
      .bind(JSON.stringify(dummy), uploadId)
      .run();

    const last = await fetchDocker(location, { method: 'PATCH', headers, body: 'a' });
    const overflow = await fetchDocker(location, { method: 'PATCH', headers, body: 'b' });

    expect(last.status).toBe(202);
    expect(overflow.status).toBe(400);
    await expect(overflow.json()).resolves.toMatchObject({
      errors: [{ code: 'BLOB_UPLOAD_INVALID' }],
    });
  });
});

describe('Docker upload chunk list byte cap', () => {
  beforeAll(applyDockerTestMigrations);

  it('refuses a chunk before writing its object once r2_chunks_json is near the row limit', async () => {
    const repository = `caps/${'l'.repeat(100)}/${'m'.repeat(100)}`;
    const credential = await seedDockerCredential('chunk-bytes-cap', {
      scopes: [
        { action: 'pull', target: repository },
        { action: 'push', target: repository },
      ],
    });
    const headers = await dockerBearerHeader(credential, [`repository:${repository}:pull,push`]);
    const start = await fetchDocker(`/v2/${repository}/blobs/uploads/`, {
      method: 'POST',
      headers,
    });
    const location = start.headers.get('Location') ?? '';
    const uploadId = start.headers.get('Docker-Upload-UUID') ?? '';
    // Long keys keep the entry count far below the count cap while the JSON hits the byte cap.
    const prefix = `docker/uploads/${uploadId}/data.chunks/`;
    const dummy: Array<{ key: string; offset: number; size: number }> = [];
    let bytes = 2;
    while (bytes < MAX_UPLOAD_CHUNKS_JSON_BYTES - 150) {
      const entry = { key: `${prefix}${dummy.length}-${'x'.repeat(400)}`, offset: 0, size: 0 };
      bytes += JSON.stringify(entry).length + 1;
      dummy.push(entry);
    }

    expect(dummy.length).toBeLessThan(MAX_UPLOAD_CHUNKS);
    await testEnv.DB.prepare('UPDATE docker_uploads SET r2_chunks_json = ? WHERE id = ?')
      .bind(JSON.stringify(dummy), uploadId)
      .run();

    const overflow = await fetchDocker(location, {
      method: 'PATCH',
      headers,
      body: 'a'.repeat(32),
    });
    const streamed = await fetchDocker(location, {
      method: 'PATCH',
      headers: { ...headers, 'Transfer-Encoding': 'chunked' },
      body: new Blob(['b'.repeat(32)]).stream(),
      duplex: 'half',
    } as RequestInit);

    expect(overflow.status).toBe(400);
    await expect(overflow.json()).resolves.toMatchObject({
      errors: [
        {
          code: 'BLOB_UPLOAD_INVALID',
          message: 'upload session has too many chunks; upload with larger chunks',
        },
      ],
    });
    expect(streamed.status).toBe(400);
    const objects = await testEnv.BUCKET.list({
      prefix: `docker/uploads/${uploadId}/`,
    });
    expect(objects.objects).toEqual([]);
    const row = await testEnv.DB.prepare(
      'SELECT length(r2_chunks_json) AS size FROM docker_uploads WHERE id = ?',
    )
      .bind(uploadId)
      .first<{ size: number }>();
    expect(row?.size).toBeLessThan(2_000_000);
  });
});

describe('Docker garbage collection races', () => {
  beforeAll(applyDockerTestMigrations);

  const deletes = { ...testEnv, DOCKER_ENABLE_DELETE: 'true' } as Env;

  it('purges a soft-deleted manifest, its descriptors, and its object', async () => {
    await seedRepository('gc/purge');
    await seedManifestRow('gc/purge', 21, 1);
    await testEnv.BUCKET.put(dockerManifestKey('gc/purge', digestFor(21)), '{}');
    await seedDescriptor('gc/purge', 21);

    // Past the grace period queued objects wait for before they are deleted.
    const result = await runDocker(
      deletes,
      runDockerCleanup(Math.floor(Date.now() / 1000) + 2 * 60 * 60),
    );
    expect(result.purgedManifests).toBeGreaterThanOrEqual(1);
    await expect(manifestRow('gc/purge', 21)).resolves.toBeNull();
    await expect(
      testEnv.BUCKET.get(dockerManifestKey('gc/purge', digestFor(21))),
    ).resolves.toBeNull();
    await expect(descriptorCount('gc/purge', 21)).resolves.toBe(0);
  });

  it('keeps a manifest that is re-pushed between the select and the purge', async () => {
    await seedRepository('gc/race');
    await seedManifestRow('gc/race', 22, 1);
    const key = dockerManifestKey('gc/race', digestFor(22));
    await testEnv.BUCKET.put(key, '{}');
    await seedDescriptor('gc/race', 22);
    // Re-push right after the cleanup read its candidates: clears deleted_at.
    const racing = afterD1Statement(
      testEnv,
      (query) => query.includes('SELECT repository_name, digest'),
      async () => {
        await testEnv.DB.prepare(
          'UPDATE docker_manifests SET deleted_at = NULL WHERE repository_name = ?',
        )
          .bind('gc/race')
          .run();
      },
    );
    const result = await runDocker({ ...racing, DOCKER_ENABLE_DELETE: 'true' }, runDockerCleanup());
    expect(result.purgedManifests).toBe(0);
    await expect(manifestRow('gc/race', 22)).resolves.not.toBeNull();
    await expect(testEnv.BUCKET.get(key)).resolves.not.toBeNull();
    await expect(descriptorCount('gc/race', 22)).resolves.toBe(1);
  });
});

describe('Docker blob record duplicate detection', () => {
  beforeAll(applyDockerTestMigrations);

  it('keeps the first recorded object and reports it to the losing commit', async () => {
    const digest = digestFor(31);
    const first = dockerBlobKey(digest, 'first');
    const second = dockerBlobKey(digest, 'second');
    await testEnv.BUCKET.put(first, 'x');
    await testEnv.BUCKET.put(second, 'x');

    await testEnv.DB.prepare('INSERT INTO docker_object_deletions (object_key) VALUES (?), (?)')
      .bind(first, second)
      .run();
    const winner = await runDocker(testEnv, recordBlob(digest, 1, first, null));
    const loser = await runDocker(testEnv, recordBlob(digest, 1, second, null));

    expect(winner).toBe(first);
    expect(loser).toBe(first);
    await expect(
      testEnv.DB.prepare('SELECT r2_key FROM docker_blobs WHERE digest = ?').bind(digest).first(),
    ).resolves.toEqual({ r2_key: first });
  });

  it('takes over a row whose object has gone missing', async () => {
    const digest = digestFor(32);
    const stale = dockerBlobKey(digest, 'stale');
    const fresh = dockerBlobKey(digest, 'fresh');
    await testEnv.BUCKET.put(fresh, 'x');
    await testEnv.DB.prepare('INSERT INTO docker_blobs (digest, size, r2_key) VALUES (?, 1, ?)')
      .bind(digest, stale)
      .run();

    await testEnv.DB.prepare('INSERT INTO docker_object_deletions (object_key) VALUES (?)')
      .bind(fresh)
      .run();
    await expect(runDocker(testEnv, recordBlob(digest, 1, fresh, null))).resolves.toBe(fresh);
    await expect(
      testEnv.DB.prepare('SELECT r2_key FROM docker_blobs WHERE digest = ?').bind(digest).first(),
    ).resolves.toEqual({ r2_key: fresh });
  });
});

describe('Docker credential CIDR allow-lists fail closed', () => {
  beforeAll(applyDockerTestMigrations);

  const request = new Request('http://localhost/v2/', {
    headers: { 'CF-Connecting-IP': '203.0.113.9' },
  });

  it('denies malformed allow-lists and allows valid ones', () => {
    for (const malformed of [
      'not json',
      '{}',
      '"203.0.113.0/24"',
      '[1]',
      '["203.0.113.0/24", 5]',
      'null',
      '[""]',
      '["bogus"]',
    ]) {
      expect({ malformed, allowed: isRequestAllowedByCidr(malformed, request) }).toEqual({
        malformed,
        allowed: false,
      });
    }

    expect(isRequestAllowedByCidr('[]', request)).toBe(true);
    expect(isRequestAllowedByCidr('["203.0.113.0/24"]', request)).toBe(true);
    expect(isRequestAllowedByCidr('["198.51.100.0/24"]', request)).toBe(false);
  });

  it('rejects a bearer whose credential stores a non-array allow-list', async () => {
    const credential = await seedDockerCredential('cidr-object', {
      scopes: [{ action: 'pull', target: 'cidr/x' }],
    });
    const headers = await dockerBearerHeader(credential, ['repository:cidr/x:pull']);
    expect((await fetchDocker('/v2/cidr/x/tags/list', { headers })).status).not.toBe(401);

    await testEnv.DB.prepare(
      "UPDATE docker_credentials SET cidr_whitelist_json = '{}' WHERE id = ?",
    )
      .bind(credential.id)
      .run();

    expect((await fetchDocker('/v2/cidr/x/tags/list', { headers })).status).toBe(401);
  });
});

/**
 * Encodes an image manifest with the given layer count.
 */
function imageManifestBytes(count: number): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: MANIFEST_TYPE,
      config: layerDescriptor(0),
      layers: Array.from({ length: count }, (_, index) => layerDescriptor(index + 1)),
    }),
  );
}

/**
 * Encodes an index with the given child count.
 */
function indexManifestBytes(count: number): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: Array.from({ length: count }, (_, position) => layerDescriptor(position + 1)),
    }),
  );
}

/**
 * Builds a layer descriptor for descriptor-cap tests.
 */
function layerDescriptor(index: number) {
  return {
    mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip',
    digest: digestFor(index),
    size: 1,
  };
}

/**
 * Builds a valid sha256 digest from a number.
 */
function digestFor(value: number): string {
  return `sha256:${value.toString(16).padStart(64, '0')}`;
}

/**
 * Inserts a repository when missing.
 */
async function seedRepository(name: string) {
  await testEnv.DB.prepare(
    'INSERT OR IGNORE INTO docker_repositories (name, normalized_name) VALUES (?, ?)',
  )
    .bind(name, name)
    .run();
}

/**
 * Inserts a manifest row with a manifest-key object path.
 */
async function seedManifestRow(repository: string, id: number, deletedAt: number | null) {
  await testEnv.DB.prepare(
    `
      INSERT OR IGNORE INTO docker_manifests (repository_name, digest, media_type, size, manifest_json, r2_key, deleted_at)
      VALUES (?, ?, ?, 2, '{}', ?, ?)
    `,
  )
    .bind(
      repository,
      digestFor(id),
      MANIFEST_TYPE,
      dockerManifestKey(repository, digestFor(id)),
      deletedAt,
    )
    .run();
}

/**
 * Inserts a blob descriptor for a seeded manifest.
 */
async function seedDescriptor(repository: string, id: number) {
  await testEnv.DB.prepare(
    `
      INSERT INTO docker_manifest_descriptors
        (repository_name, manifest_digest, target_kind, target_digest, purpose, position)
      VALUES (?, ?, 'blob', ?, 'layer', 0)
    `,
  )
    .bind(repository, digestFor(id), digestFor(id + 1000))
    .run();
}

/**
 * Loads a manifest row.
 */
function manifestRow(repository: string, id: number) {
  return testEnv.DB.prepare(
    'SELECT digest FROM docker_manifests WHERE repository_name = ? AND digest = ?',
  )
    .bind(repository, digestFor(id))
    .first();
}

/**
 * Counts descriptors of a manifest.
 */
async function descriptorCount(repository: string, id: number): Promise<number> {
  const row = await testEnv.DB.prepare(
    'SELECT count(*) AS total FROM docker_manifest_descriptors WHERE repository_name = ? AND manifest_digest = ?',
  )
    .bind(repository, digestFor(id))
    .first<{ total: number }>();
  return row?.total ?? 0;
}
