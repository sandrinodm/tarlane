import { hashTokenSecret, maskTokenSecret, tokenPrefixForSecret } from '@tarlane/credentials';
import { applyD1Migrations } from 'cloudflare:test';
import { Schema } from 'effect';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import referenceJson from '../../../reference/npm-registry-api.openapi.json';
import { packageArchive } from '../../test/archive.ts';
import { testEnv } from '../../test/env.ts';
import { fetchWithRegistryAuthDisabled, seedRegistryTokenOwner } from '../../test/registry-auth.ts';

const ReferenceOperationSchema = Schema.Struct({
  operationId: Schema.optionalKey(Schema.String),
  responses: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
});
const ReferencePathItemSchema = Schema.Struct({
  get: Schema.optionalKey(ReferenceOperationSchema),
  put: Schema.optionalKey(ReferenceOperationSchema),
  post: Schema.optionalKey(ReferenceOperationSchema),
  delete: Schema.optionalKey(ReferenceOperationSchema),
  patch: Schema.optionalKey(ReferenceOperationSchema),
  head: Schema.optionalKey(ReferenceOperationSchema),
  options: Schema.optionalKey(ReferenceOperationSchema),
});
const ReferenceOpenApiSchema = Schema.Struct({
  paths: Schema.Record(Schema.String, ReferencePathItemSchema),
});

const npmReference = Schema.decodeSync(ReferenceOpenApiSchema)(referenceJson);

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await testEnv.DB.prepare('UPDATE npm_passthrough_settings SET enabled = 0 WHERE id = ?')
    .bind('default')
    .run();
});

describe('stage routes', () => {
  it.each([
    ['/-/stage/package/{package-name}', 'post', 'stagePackageVersion', '201'] as const,
    ['/-/stage', 'get', 'getStageItems', '200'] as const,
    ['/-/stage/{stage-id}', 'get', 'getStagePackageVersion', '200'] as const,
    ['/-/stage/{stage-id}', 'delete', 'deleteStagePackageVersion', '204'] as const,
    ['/-/stage/{stage-id}/approve', 'post', 'approveStagePackageVersion', '201'] as const,
    ['/-/stage/{stage-id}/tarball', 'get', 'getStagePackageTarball', '200'] as const,
    [
      '/-/package/{package-name}/version/{version}/status',
      'get',
      'getPackageVersionStatus',
      '200',
    ] as const,
  ])(
    'keeps the npm reference stage operation %s %s pinned as %s',
    (path, method, operationId, successStatus) => {
      const operation = npmReference.paths[path]?.[method];
      expect(operation?.operationId).toBe(operationId);
      expect(operation?.responses?.[successStatus]).toBeDefined();
    },
  );

  it.each(['streamed', 'legacy'])('approves a staged document in %s format', async (format) => {
    const token = await seedToken('stage-owner');
    const packageName = `pkg-stage-${crypto.randomUUID()}`;
    const statusPath = `/-/package/${encodeURIComponent(packageName)}/version/1.0.0/status`;

    const staged = await request(token, `/-/stage/package/${encodeURIComponent(packageName)}`, {
      method: 'POST',
      body: JSON.stringify(publishDocument(packageName, '1.0.0')),
    });
    const { stageId } = await staged.json<{ stageId: string }>();
    const documentKey = `_staged/${stageId}/document.json`;
    const storedDocument = await testEnv.BUCKET.get(documentKey);
    expect(storedDocument?.customMetadata?.format).toBe('npm-publish-document-v2');
    await expect(storedDocument?.json()).resolves.toMatchObject({
      _attachments: { [`${packageName}-1.0.0.tgz`]: { data: null } },
    });
    if (format === 'legacy') {
      await testEnv.BUCKET.put(documentKey, JSON.stringify(publishDocument(packageName, '1.0.0')));
    }

    const duplicate = await request(token, `/-/stage/package/${encodeURIComponent(packageName)}`, {
      method: 'POST',
      body: JSON.stringify(publishDocument(packageName, '1.0.0')),
    });
    const stagedStatus = await request(token, statusPath);
    const beforeApproval = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}`,
    );
    const listed = await request(token, `/-/stage?package=${encodeURIComponent(packageName)}`);
    const item = await request(token, `/-/stage/${stageId}`);
    const tarball = await request(token, `/-/stage/${stageId}/tarball`);
    const selfApproved = await request(token, `/-/stage/${stageId}/approve`, { method: 'POST' });
    const reviewer = await seedToken('stage-reviewer');
    const approved = await request(reviewer, `/-/stage/${stageId}/approve`, { method: 'POST' });
    const afterApproval = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}`,
    );
    const publishedStatus = await request(token, statusPath);
    const goneAfterApproval = await request(token, `/-/stage/${stageId}`);
    const stagedObjects = await testEnv.BUCKET.list({ prefix: `_staged/${stageId}/` });

    expect(staged.status).toBe(201);
    // npm rejects stage ids that are not UUIDs before calling the registry.
    expect(stageId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(duplicate.status).toBe(409);
    await expect(stagedStatus.json()).resolves.toEqual({
      packageName,
      version: '1.0.0',
      status: 'staged',
    });
    expect(beforeApproval.status).toBe(404);
    await expect(listed.json()).resolves.toMatchObject({
      items: [
        {
          id: stageId,
          packageName,
          version: '1.0.0',
          tag: 'latest',
          access: 'public',
          status: 'staged',
        },
      ],
      page: 0,
      total: 1,
    });
    await expect(item.json()).resolves.toMatchObject({
      id: stageId,
      actor: 'stage-owner',
      actorType: 'user',
    });
    expect(new Uint8Array(await tarball.arrayBuffer())).toEqual(
      packageArchive(packageName, '1.0.0'),
    );
    expect(selfApproved.status).toBe(403);
    expect(approved.status).toBe(201);
    await expect(afterApproval.json()).resolves.toMatchObject({
      'dist-tags': { latest: '1.0.0' },
      versions: { '1.0.0': { version: '1.0.0' } },
    });
    await expect(publishedStatus.json()).resolves.toEqual({
      packageName,
      version: '1.0.0',
      status: 'published',
    });
    expect(goneAfterApproval.status).toBe(404);
    expect(stagedObjects.objects).toEqual([]);
  });

  it('stages a libnpmpublish-shaped provenance sidecar and serves the attestation after approval', async () => {
    const token = await seedToken('stage-provenance-owner');
    const reviewer = await seedToken('stage-provenance-reviewer');
    const packageName = `pkg-stage-prov-${crypto.randomUUID()}`;
    const sha512 = [
      ...new Uint8Array(
        await crypto.subtle.digest('SHA-512', packageArchive(packageName, '1.0.0')),
      ),
    ]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
    const statement = {
      _type: 'https://in-toto.io/Statement/v1',
      subject: [{ name: `pkg:npm/${packageName}@1.0.0`, digest: { sha512 } }],
      predicateType: 'https://slsa.dev/provenance/v1',
      predicate: {},
    };
    const bundle = {
      mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json',
      verificationMaterial: { certificate: { rawBytes: 'Y2VydA==' }, tlogEntries: [] },
      dsseEnvelope: {
        payload: btoa(JSON.stringify(statement)),
        payloadType: 'application/vnd.in-toto+json',
        signatures: [{ sig: 'c2ln', keyid: '' }],
      },
    };
    const baseDocument = publishDocument(packageName, '1.0.0');
    const document = {
      ...baseDocument,
      _attachments: {
        ...baseDocument._attachments,
        [`${packageName}-1.0.0.sigstore`]: {
          content_type: bundle.mediaType,
          data: JSON.stringify(bundle),
          length: JSON.stringify(bundle).length,
        },
      },
    };
    const staged = await request(token, `/-/stage/package/${encodeURIComponent(packageName)}`, {
      method: 'POST',
      body: JSON.stringify(document),
    });
    const { stageId } = await staged.json<{ stageId: string }>();
    const approved = await request(reviewer, `/-/stage/${stageId}/approve`, { method: 'POST' });
    const attestations = await request(
      token,
      `/-/npm/v1/attestations/${encodeURIComponent(`${packageName}@1.0.0`)}`,
    );

    expect(staged.status).toBe(201);
    expect(approved.status).toBe(201);
    await expect(attestations.json()).resolves.toEqual({
      attestations: [{ predicateType: 'https://slsa.dev/provenance/v1', bundle }],
    });
  });

  it('requires an admin token to approve when the publish policy restricts automation', async () => {
    const owner = await seedToken('stage-policy-owner');
    const packageName = `pkg-stage-policy-${crypto.randomUUID()}`;
    const published = await request(owner, `/${encodeURIComponent(packageName)}`, {
      method: 'PUT',
      body: JSON.stringify(publishDocument(packageName, '1.0.0')),
    });
    await testEnv.DB.prepare('UPDATE npm_packages SET publish_requires_tfa = 1 WHERE name = ?')
      .bind(packageName)
      .run();
    const ci = await seedToken('stage-policy-ci', {
      kind: 'automation',
      publishPackage: packageName,
    });
    const otherCi = await seedToken('stage-policy-other-ci', {
      kind: 'automation',
      ownerRole: 'member',
      publishPackage: packageName,
    });

    const staged = await request(ci, `/-/stage/package/${encodeURIComponent(packageName)}`, {
      method: 'POST',
      body: JSON.stringify(publishDocument(packageName, '1.1.0')),
    });
    const { stageId } = await staged.json<{ stageId: string }>();
    const automationApproval = await request(otherCi, `/-/stage/${stageId}/approve`, {
      method: 'POST',
    });
    const adminApproval = await request(owner, `/-/stage/${stageId}/approve`, { method: 'POST' });

    expect(published.status).toBe(200);
    expect(staged.status).toBe(201);
    expect(automationApproval.status).toBe(403);
    expect(adminApproval.status).toBe(201);
  });

  it('refuses approval by a second token of the admin who staged under a restrictive publish policy', async () => {
    const owner = await seedToken('stage-same-admin-owner');
    const packageName = `pkg-stage-same-admin-${crypto.randomUUID()}`;
    await request(owner, `/${encodeURIComponent(packageName)}`, {
      method: 'PUT',
      body: JSON.stringify(publishDocument(packageName, '1.0.0')),
    });
    await testEnv.DB.prepare('UPDATE npm_packages SET publish_requires_tfa = 1 WHERE name = ?')
      .bind(packageName)
      .run();
    const stager = await seedToken('stage-same-admin-stager', {
      kind: 'automation',
      publishPackage: packageName,
    });
    const sameAdmin = await seedToken('stage-same-admin-approver', {
      kind: 'automation',
      publishPackage: packageName,
      sharedOwnerOf: stager,
    });

    const staged = await request(stager, `/-/stage/package/${encodeURIComponent(packageName)}`, {
      method: 'POST',
      body: JSON.stringify(publishDocument(packageName, '1.1.0')),
    });
    const { stageId } = await staged.json<{ stageId: string }>();
    const approval = await request(sameAdmin, `/-/stage/${stageId}/approve`, { method: 'POST' });
    expect(approval.status).toBe(403);
    await expect(approval.json()).resolves.toMatchObject({
      reason: expect.stringContaining('administrator other than the one who staged it'),
    });
  });

  it('lets a different administrator approve under a restrictive publish policy', async () => {
    const owner = await seedToken('stage-other-admin-owner');
    const packageName = `pkg-stage-other-admin-${crypto.randomUUID()}`;
    await request(owner, `/${encodeURIComponent(packageName)}`, {
      method: 'PUT',
      body: JSON.stringify(publishDocument(packageName, '1.0.0')),
    });
    await testEnv.DB.prepare('UPDATE npm_packages SET publish_requires_tfa = 1 WHERE name = ?')
      .bind(packageName)
      .run();
    const stager = await seedToken('stage-other-admin-stager', {
      kind: 'automation',
      publishPackage: packageName,
    });
    const otherAdmin = await seedToken('stage-other-admin-approver', {
      kind: 'automation',
      publishPackage: packageName,
    });

    const staged = await request(stager, `/-/stage/package/${encodeURIComponent(packageName)}`, {
      method: 'POST',
      body: JSON.stringify(publishDocument(packageName, '1.1.0')),
    });
    const { stageId } = await staged.json<{ stageId: string }>();
    const approval = await request(otherAdmin, `/-/stage/${stageId}/approve`, { method: 'POST' });
    expect(approval.status).toBe(201);
  });

  it('refuses approval by a member-owned token under a restrictive publish policy', async () => {
    const owner = await seedToken('stage-member-owner');
    const packageName = `pkg-stage-member-${crypto.randomUUID()}`;
    await request(owner, `/${encodeURIComponent(packageName)}`, {
      method: 'PUT',
      body: JSON.stringify(publishDocument(packageName, '1.0.0')),
    });
    await testEnv.DB.prepare('UPDATE npm_packages SET publish_requires_tfa = 1 WHERE name = ?')
      .bind(packageName)
      .run();
    const stager = await seedToken('stage-member-stager', {
      kind: 'automation',
      publishPackage: packageName,
    });
    const member = await seedToken('stage-member-approver', {
      kind: 'automation',
      ownerRole: 'member',
      publishPackage: packageName,
    });

    const staged = await request(stager, `/-/stage/package/${encodeURIComponent(packageName)}`, {
      method: 'POST',
      body: JSON.stringify(publishDocument(packageName, '1.1.0')),
    });
    const { stageId } = await staged.json<{ stageId: string }>();
    const approval = await request(member, `/-/stage/${stageId}/approve`, { method: 'POST' });
    expect(approval.status).toBe(403);
  });

  it('answers approval of a corrupt staged document with a storage error instead of crashing', async () => {
    const token = await seedToken('stage-corrupt-owner');
    const reviewer = await seedToken('stage-corrupt-reviewer');
    const packageName = `pkg-stage-corrupt-${crypto.randomUUID()}`;
    const staged = await request(token, `/-/stage/package/${encodeURIComponent(packageName)}`, {
      method: 'POST',
      body: JSON.stringify(publishDocument(packageName, '1.0.0')),
    });
    const { stageId } = await staged.json<{ stageId: string }>();
    await testEnv.BUCKET.put(`_staged/${stageId}/document.json`, '{"truncated":');
    const approved = await request(reviewer, `/-/stage/${stageId}/approve`, { method: 'POST' });
    const stillStaged = await request(token, `/-/stage/${stageId}`);

    expect(staged.status).toBe(201);
    expect(approved.status).toBe(500);
    await expect(approved.json()).resolves.toMatchObject({
      type: 'storage_error',
      code: 'E_STORAGE_FAILED',
    });
    expect(stillStaged.status).toBe(200);
  });

  it('reserves the name of a new package so installs never fall through to upstream', async () => {
    await testEnv.DB.prepare('UPDATE npm_passthrough_settings SET enabled = 1 WHERE id = ?')
      .bind('default')
      .run();
    const upstreamFetch = vi.fn<typeof fetch>(async () => Response.json({ name: 'someone-else' }));
    vi.stubGlobal('fetch', upstreamFetch);
    const token = await seedToken('stage-reserve');
    const packageName = `pkg-stage-reserve-${crypto.randomUUID()}`;
    const staged = await request(token, `/-/stage/package/${encodeURIComponent(packageName)}`, {
      method: 'POST',
      body: JSON.stringify(publishDocument(packageName, '1.0.0')),
    });
    const packument = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}`,
    );
    const version = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}/1.0.0`,
    );

    expect(staged.status).toBe(201);
    expect(packument.status).toBe(404);
    expect(version.status).toBe(404);
    expect(upstreamFetch).not.toHaveBeenCalled();
  });

  it('refuses to stage a scoped package without an active organization', async () => {
    const token = await seedToken('stage-no-org');
    const packageName = `@stage-no-org-${crypto.randomUUID()}/pkg`;
    const staged = await request(token, `/-/stage/package/${encodeURIComponent(packageName)}`, {
      method: 'POST',
      body: JSON.stringify(publishDocument(packageName, '1.0.0')),
    });
    expect(staged.status).toBe(403);
    await expect(staged.json()).resolves.toMatchObject({ code: 'E_ORGANIZATION_REQUIRED' });
  });

  it('paginates staged versions across scan chunks and only lists readable packages', async () => {
    const admin = await seedToken('stage-page-admin');
    const visiblePackage = `pkg-stage-page-a-${crypto.randomUUID()}`;
    const hiddenPackage = `pkg-stage-page-b-${crypto.randomUUID()}`;
    const session = await seedToken('stage-page-session', {
      kind: 'oidc_session',
      publishPackage: visiblePackage,
      actions: ['stage'],
    });
    const insert = testEnv.DB.prepare(
      `INSERT INTO npm_staged_versions
        (id, package_name, version, tag, access, shasum, document_r2_key, tarball_r2_key, actor_type, created_at)
       VALUES (?, ?, ?, 'latest', 'public', 'sha', ?, ?, 'user', ?)`,
    );
    const statements: Array<D1PreparedStatement> = [];
    for (let index = 0; index < 230; index += 1) {
      const id = crypto.randomUUID();
      const name = index % 50 === 0 ? visiblePackage : hiddenPackage;
      statements.push(
        insert.bind(
          id,
          name,
          `1.0.${index}`,
          `_staged/${id}/doc`,
          `_staged/${id}/t.tgz`,
          1_900_000_000 + index,
        ),
      );
    }

    await testEnv.DB.batch(statements);

    const pageResults = await Promise.all(
      [0, 1, 2].map(async (page) => {
        const response = await request(
          admin,
          `/-/stage?package=${encodeURIComponent(hiddenPackage)}&page=${page}&perPage=100`,
        );
        const body = await response.json<{
          items: Array<{ id: string; version: string }>;
          total: number;
          page: number;
        }>();
        return { page, body };
      }),
    );
    const collected: Array<string> = [];
    for (const { page, body } of pageResults) {
      expect(body.total).toBe(225);
      expect(body.page).toBe(page);
      expect(body.items.length).toBe(page === 2 ? 25 : 100);
      collected.push(...body.items.map((item) => item.version));
    }

    expect(new Set(collected).size).toBe(225);
    // Newest first.
    expect(collected[0]).toBe('1.0.229');

    const scoped = await request(session, '/-/stage?perPage=10');
    const scopedBody = await scoped.json<{
      items: Array<{ packageName: string }>;
      total: number;
    }>();
    expect(scopedBody.total).toBe(5);
    expect(scopedBody.items.every((item) => item.packageName === visiblePackage)).toBe(true);
    const beyond = await request(session, '/-/stage?page=3');
    await expect(beyond.json()).resolves.toMatchObject({ items: [], total: 5, page: 3 });
  });

  it('discards staged versions and keeps approval away from sessions and other tokens', async () => {
    const owner = await seedToken('stage-discard-owner');
    const packageName = `pkg-stage-discard-${crypto.randomUUID()}`;
    const session = await seedToken('stage-session', {
      kind: 'oidc_session',
      publishPackage: packageName,
      actions: ['stage'],
    });
    const reader = await seedToken('stage-reader', { canPublish: 0 });
    const readerStage = await request(
      reader,
      `/-/stage/package/${encodeURIComponent(packageName)}`,
      {
        method: 'POST',
        body: JSON.stringify(publishDocument(packageName, '1.0.0')),
      },
    );
    const sessionStage = await request(
      session,
      `/-/stage/package/${encodeURIComponent(packageName)}`,
      {
        method: 'POST',
        body: JSON.stringify({ ...publishDocument(packageName, '1.0.0'), access: 'restricted' }),
      },
    );
    const { stageId } = await sessionStage.json<{ stageId: string }>();
    const sessionApprove = await request(session, `/-/stage/${stageId}/approve`, {
      method: 'POST',
    });
    const readerView = await request(reader, `/-/stage/${stageId}`);
    const readerList = await request(reader, '/-/stage');
    const item = await request(owner, `/-/stage/${stageId}`);
    const discarded = await request(owner, `/-/stage/${stageId}`, { method: 'DELETE' });
    const afterDiscard = await request(owner, `/-/stage/${stageId}`);
    const status = await request(
      owner,
      `/-/package/${encodeURIComponent(packageName)}/version/1.0.0/status`,
    );

    expect(readerStage.status).toBe(403);
    expect(sessionStage.status).toBe(201);
    expect(sessionApprove.status).toBe(403);
    expect(readerView.status).toBe(404);
    await expect(readerList.json()).resolves.toMatchObject({ items: [], total: 0 });
    await expect(item.json()).resolves.toMatchObject({ actorType: 'automation' });
    expect(discarded.status).toBe(204);
    expect(afterDiscard.status).toBe(404);
    expect(status.status).toBe(404);
  });
});

/**
 * Sends an authenticated JSON request.
 */
function request(token: string, path: string, init: RequestInit = {}): Promise<Response> {
  return fetchWithRegistryAuthDisabled(testEnv, path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  });
}

/**
 * Builds an npm publish document with one tarball attachment.
 */
function publishDocument(packageName: string, version: string) {
  const attachmentName = `${packageName}-${version}.tgz`;
  const bytes = packageArchive(packageName, version);
  return {
    _id: packageName,
    name: packageName,
    access: 'public',
    'dist-tags': { latest: version },
    versions: {
      [version]: {
        name: packageName,
        version,
        dist: { tarball: `${testEnv.NPM_REGISTRY_PUBLIC_URL}/${packageName}/-/${attachmentName}` },
      },
    },
    _attachments: {
      [attachmentName]: {
        content_type: 'application/octet-stream',
        data: btoa(String.fromCharCode(...bytes)),
        length: bytes.byteLength,
      },
    },
  };
}

/**
 * Reads the owner user id of the token with the given secret.
 */
async function ownerOf(secret: string): Promise<string> {
  const row = await testEnv.DB.prepare(
    'SELECT owner_user_id AS ownerUserId FROM npm_tokens WHERE token_hash = ?',
  )
    .bind(await hashTokenSecret(secret))
    .first<{ ownerUserId: string }>();
  return row?.ownerUserId ?? '';
}

/**
 * Seeds a registry token, optionally granted one package, and returns its secret.
 */
async function seedToken(
  name: string,
  options: {
    kind?: 'admin' | 'automation' | 'oidc_session';
    ownerRole?: 'admin' | 'member';
    sharedOwnerOf?: string;
    canPublish?: 0 | 1;
    publishPackage?: string;
    actions?: Array<'publish' | 'stage' | 'dist_tag'>;
  } = {},
): Promise<string> {
  const id = crypto.randomUUID();
  const secret = `fnt_${id.replaceAll('-', '')}`;
  const tokenId = `token-${id}`;
  const ownerUserId =
    options.sharedOwnerOf === undefined
      ? await seedRegistryTokenOwner(testEnv, tokenId, options.ownerRole)
      : await ownerOf(options.sharedOwnerOf);
  await testEnv.DB.prepare(
    `
      INSERT INTO npm_tokens (
        id, name, token_prefix, token_hash, token_mask, owner_user_id, kind, can_publish, expires_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
  )
    .bind(
      tokenId,
      name,
      tokenPrefixForSecret(secret),
      await hashTokenSecret(secret),
      maskTokenSecret(secret),
      ownerUserId,
      options.kind ?? 'admin',
      options.canPublish ?? 1,
      options.kind === 'oidc_session' ? Math.floor(Date.now() / 1000) + 900 : null,
    )
    .run();
  if (options.publishPackage !== undefined) {
    const publishPackage = options.publishPackage;
    await Promise.all(
      (options.actions ?? ['publish']).map((action) =>
        testEnv.DB.prepare(
          "INSERT INTO npm_token_scopes (token_id, entity, action, target) VALUES (?, 'package', ?, ?)",
        )
          .bind(tokenId, action, publishPackage)
          .run(),
      ),
    );

    // Member owners also hold the publish grant that their tokens need.
    if (options.ownerRole === 'member') {
      await testEnv.DB.prepare(
        'INSERT INTO npm_publish_grants (id, user_id, package_name) VALUES (?, ?, ?)',
      )
        .bind(crypto.randomUUID(), ownerUserId, options.publishPackage)
        .run();
    }
  }

  return secret;
}
