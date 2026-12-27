import { applyD1Migrations } from 'cloudflare:test';
import { Schema } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';

import { testEnv } from '../../test/env.ts';
import {
  get,
  headers,
  publishDocument,
  put,
  removePublishGrants,
  seedOrganization,
  seedPublishGrant,
  seedScopes,
  seedToken,
} from '../../test/npm-fixtures.ts';
import { fetchWithRegistryAuthDisabled } from '../../test/registry-auth.ts';

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

/**
 * Seeds a member-owned automation token with full package scopes.
 */
async function seedMember(name: string, packageOrScope: string): Promise<string> {
  const member = await seedToken(name, { kind: 'automation', ownerRole: 'member' });
  const scopes = ['read', 'publish', 'stage', 'dist_tag'].map((action): [string, string] => [
    action,
    packageOrScope,
  ]);
  await seedScopes(member, scopes);
  return member;
}

/**
 * Sends a JSON request with a token.
 */
function send(secret: string, path: string, method: string, body?: unknown): Promise<Response> {
  const init: RequestInit = { method, headers: headers(secret) };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
  }

  return fetchWithRegistryAuthDisabled(testEnv, path, init);
}

describe('member publish grants', () => {
  it('lets a member with a package grant publish, tag, deprecate and unpublish', async () => {
    const admin = await seedToken('grant-admin');
    const packageName = `grant-pkg-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    const member = await seedMember('grant-member', packageName);
    await seedPublishGrant(member, { packageName });

    const publish = await put(member, packageName, publishDocument(packageName, '1.1.0'));
    const tag = await send(member, `/-/package/${packageName}/dist-tags/beta`, 'PUT', '1.0.0');
    const packument = await (
      await get(member, `/${packageName}?write=true`)
    ).json<{ _rev: string; versions: Record<string, { deprecated?: string }> }>();
    const v1 = packument.versions['1.0.0'];
    if (v1 !== undefined) {
      v1.deprecated = 'old';
    }

    const deprecate = await send(
      member,
      `/${encodeURIComponent(packageName)}/-rev/${packument._rev}`,
      'PUT',
      packument,
    );
    const fresh = await (await get(member, `/${packageName}?write=true`)).json<{ _rev: string }>();
    const unpublish = await send(member, `/${packageName}/-rev/${fresh._rev}`, 'DELETE');

    expect(publish.status).toBe(200);
    expect(tag.status).toBe(200);
    expect(deprecate.status).toBe(200);
    expect(unpublish.status).toBe(200);
  });

  it('rejects a member without a covering grant with a clear message', async () => {
    const admin = await seedToken('nogrant-admin');
    const packageName = `nogrant-pkg-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    const member = await seedMember('nogrant-member', packageName);
    const publish = await put(member, packageName, publishDocument(packageName, '1.1.0'));
    const tag = await send(member, `/-/package/${packageName}/dist-tags/beta`, 'PUT', '1.0.0');
    const stage = await send(
      member,
      `/-/stage/package/${packageName}`,
      'POST',
      publishDocument(packageName, '1.2.0'),
    );
    const body = await publish.json<{ error: string; code?: string }>();
    const read = await get(member, `/${packageName}`);

    expect(publish.status).toBe(403);
    expect(JSON.stringify(body)).toContain(
      `your account does not have publish access to ${packageName}; ask an owner or administrator to grant it`,
    );
    expect(tag.status).toBe(403);
    expect(stage.status).toBe(403);
    expect(read.status).toBe(200);
  });

  it('applies organization grants to existing and new packages in the scope', async () => {
    const admin = await seedToken('org-admin');
    const scope = `@grant${crypto.randomUUID().slice(0, 8)}`;
    await seedOrganization(scope);
    const existing = `${scope}/existing`;
    await put(admin, existing, publishDocument(existing, '1.0.0'));
    const member = await seedMember('org-member', '*');
    await seedPublishGrant(member, { organizationScope: scope });
    const created = `${scope}/created`;
    const otherScope = `@other${crypto.randomUUID().slice(0, 8)}`;
    await seedOrganization(otherScope);

    const update = await put(member, existing, publishDocument(existing, '1.1.0'));
    const create = await put(member, created, publishDocument(created, '1.0.0'));
    const elsewhere = await put(
      member,
      `${otherScope}/pkg`,
      publishDocument(`${otherScope}/pkg`, '1.0.0'),
    );
    const unscopedName = `unscoped-${crypto.randomUUID()}`;
    const unscoped = await put(member, unscopedName, publishDocument(unscopedName, '1.0.0'));

    expect(update.status).toBe(200);
    expect(create.status).toBe(200);
    expect(elsewhere.status).toBe(403);
    expect(unscoped.status).toBe(403);
  });

  it('removes publish access on the next request after a grant is revoked', async () => {
    const admin = await seedToken('revoke-admin');
    const packageName = `revoke-pkg-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    const member = await seedMember('revoke-member', packageName);
    await seedPublishGrant(member, { packageName });

    const before = await put(member, packageName, publishDocument(packageName, '1.1.0'));
    await removePublishGrants(member);
    const after = await put(member, packageName, publishDocument(packageName, '1.2.0'));

    expect(before.status).toBe(200);
    expect(after.status).toBe(403);
  });

  it('leaves admin-owned and trusted publishing tokens unaffected', async () => {
    const admin = await seedToken('unaffected-admin');
    const packageName = `unaffected-pkg-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    const adminOwned = await seedToken('unaffected-owned', { kind: 'automation' });
    await seedScopes(adminOwned, [['publish', packageName]]);
    const session = await seedToken('unaffected-oidc', {
      kind: 'oidc_session',
      scopes: [['publish', packageName]],
    });

    const owned = await put(adminOwned, packageName, publishDocument(packageName, '1.1.0'));
    const oidc = await put(session, packageName, publishDocument(packageName, '1.2.0'));

    expect(owned.status).toBe(200);
    expect(oidc.status).toBe(200);
  });

  it('keeps admin-only actions admin-only for members with a grant', async () => {
    const admin = await seedToken('adminonly-admin');
    const packageName = `adminonly-pkg-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    const member = await seedMember('adminonly-member', packageName);
    await seedPublishGrant(member, { packageName });

    const makePublic = await send(member, `/-/package/${packageName}/access`, 'POST', {
      access: 'public',
    });
    const mfa = await send(member, `/-/package/${packageName}/access`, 'POST', {
      publish_requires_tfa: true,
    });
    const makePrivate = await send(member, `/-/package/${packageName}/access`, 'POST', {
      access: 'private',
    });

    expect(makePublic.status).toBe(403);
    expect(mfa.status).toBe(403);
    expect(makePrivate.status).toBe(200);
  });

  it('lets owners change the publish policy but not make packages public', async () => {
    const admin = await seedToken('owner-admin');
    const packageName = `owner-pkg-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    const maintainer = await seedMember('owner-maintainer', packageName);
    await seedPublishGrant(maintainer, { packageName });
    const owner = await seedMember('owner-owner', packageName);
    await seedPublishGrant(owner, { packageName }, { role: 'owner' });

    const denied = await send(maintainer, `/-/package/${packageName}/access`, 'POST', {
      publish_requires_tfa: true,
    });
    const allowed = await send(owner, `/-/package/${packageName}/access`, 'POST', {
      publish_requires_tfa: true,
    });
    const makePublic = await send(owner, `/-/package/${packageName}/access`, 'POST', {
      access: 'public',
    });

    expect(denied.status).toBe(403);
    await expect(denied.json()).resolves.toMatchObject({
      reason: 'only package owners or administrators can change the publish policy',
    });
    expect(allowed.status).toBe(200);
    expect(makePublic.status).toBe(403);
  });

  it('applies an organization owner grant and the strongest role of mixed grants', async () => {
    const admin = await seedToken('mixed-admin');
    const scope = `@mixed${crypto.randomUUID().slice(0, 8)}`;
    await seedOrganization(scope);
    const packageName = `${scope}/pkg`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    const member = await seedMember('mixed-member', packageName);
    await seedPublishGrant(member, { packageName });
    const path = `/-/package/${encodeURIComponent(packageName)}/access`;
    const maintainerOnly = await send(member, path, 'POST', { publish_requires_tfa: true });
    await seedPublishGrant(member, { organizationScope: scope }, { role: 'owner' });
    const mixed = await send(member, path, 'POST', { publish_requires_tfa: true });
    await removePublishGrants(member);
    await seedPublishGrant(member, { packageName });
    const afterRemoval = await send(member, path, 'POST', { publish_requires_tfa: false });

    expect(maintainerOnly.status).toBe(403);
    expect(mixed.status).toBe(200);
    expect(afterRemoval.status).toBe(403);
  });

  it('lets members create new scoped packages only as private', async () => {
    const admin = await seedToken('create-admin');
    const scope = `@create${crypto.randomUUID().slice(0, 8)}`;
    await seedOrganization(scope);
    const member = await seedMember('create-member', '*');
    await seedPublishGrant(member, { organizationScope: scope });
    const publicName = `${scope}/public-${crypto.randomUUID().slice(0, 8)}`;
    const privateName = `${scope}/private-${crypto.randomUUID().slice(0, 8)}`;
    const adminName = `${scope}/admin-${crypto.randomUUID().slice(0, 8)}`;

    const asPublic = await put(member, publicName, {
      ...publishDocument(publicName, '1.0.0'),
      access: 'public',
    });
    const body = await asPublic.json<{ reason?: string; code?: string }>();
    const missing = await get(admin, `/${encodeURIComponent(publicName)}`);
    const asPrivate = await put(member, privateName, publishDocument(privateName, '1.0.0'));
    const created = await get(member, `/${encodeURIComponent(privateName)}`);
    const adminPublic = await put(admin, adminName, {
      ...publishDocument(adminName, '1.0.0'),
      access: 'public',
    });

    expect(asPublic.status).toBe(403);
    expect(body).toMatchObject({
      reason:
        'only administrators can publish a new package as public; publish it without --access public',
      code: 'E_FORBIDDEN',
    });
    expect(missing.status).toBe(404);
    expect(asPrivate.status).toBe(200);
    expect(created.status).toBe(200);
    expect(adminPublic.status).toBe(200);
  });

  it('refuses member tokens staging a new public package and creates no placeholder', async () => {
    const admin = await seedToken('stagepub-admin');
    const scope = `@stagepub${crypto.randomUUID().slice(0, 8)}`;
    await seedOrganization(scope);
    const member = await seedMember('stagepub-member', '*');
    await seedPublishGrant(member, { organizationScope: scope });
    const name = `${scope}/pkg`;
    const adminName = `${scope}/admin-pkg`;

    const denied = await send(member, `/-/stage/package/${encodeURIComponent(name)}`, 'POST', {
      ...publishDocument(name, '1.0.0'),
      access: 'public',
    });
    const allowed = await send(
      member,
      `/-/stage/package/${encodeURIComponent(name)}`,
      'POST',
      publishDocument(name, '1.0.0'),
    );
    const adminStaged = await send(
      admin,
      `/-/stage/package/${encodeURIComponent(adminName)}`,
      'POST',
      {
        ...publishDocument(adminName, '1.0.0'),
        access: 'public',
      },
    );

    expect(denied.status).toBe(403);
    await expect(denied.json()).resolves.toMatchObject({
      reason:
        'only administrators can publish a new package as public; publish it without --access public',
    });
    expect(allowed.status).toBe(201);
    expect(adminStaged.status).toBe(201);
  });

  it('applies no access change when any requested change is denied', async () => {
    const admin = await seedToken('partial-admin');
    const packageName = `partial-pkg-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    const owner = await seedMember('partial-owner', packageName);
    await seedPublishGrant(owner, { packageName }, { role: 'owner' });
    const path = `/-/package/${packageName}/access`;
    /**
     * Reads the package's publish policy and visibility.
     */
    const policy = () =>
      testEnv.DB.prepare('SELECT publish_requires_tfa, visibility FROM npm_packages WHERE name = ?')
        .bind(packageName)
        .first<{ publish_requires_tfa: number; visibility: string }>();
    const before = await policy();

    const denied = await send(owner, path, 'POST', {
      publish_requires_tfa: true,
      access: 'public',
    });
    const after = await policy();

    expect(denied.status).toBe(403);
    expect(after).toEqual(before);
    expect(after?.publish_requires_tfa).toBe(0);
  });

  it('lets read-only members delete their own hooks but not update them', async () => {
    const admin = await seedToken('hookgrant-admin');
    const packageName = `hookgrant-pkg-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    const member = await seedToken('hookgrant-member', { kind: 'automation', ownerRole: 'member' });
    await seedScopes(member, [['read', packageName]]);
    const outsider = await seedToken('hookgrant-outsider', {
      kind: 'automation',
      ownerRole: 'member',
    });
    await seedScopes(outsider, [['read', packageName]]);
    const hookBody = {
      type: 'package',
      name: packageName,
      endpoint: 'https://hooks.tarlane-test.com/grant',
      secret: 's',
    };
    const created = await send(member, '/-/npm/v1/hooks/hook', 'POST', hookBody);
    const hook = await created.json<{ id: string }>();
    const update = await send(member, `/-/npm/v1/hooks/hook/${hook.id}`, 'PUT', {
      endpoint: 'https://hooks.tarlane-test.com/other',
    });
    const outsiderDelete = await send(outsider, `/-/npm/v1/hooks/hook/${hook.id}`, 'DELETE');
    const removed = await send(member, `/-/npm/v1/hooks/hook/${hook.id}`, 'DELETE');
    const adminCreated = await send(admin, '/-/npm/v1/hooks/hook', 'POST', hookBody);
    const adminHook = await adminCreated.json<{ id: string }>();
    const adminUpdate = await send(admin, `/-/npm/v1/hooks/hook/${adminHook.id}`, 'PUT', {
      endpoint: 'https://hooks.tarlane-test.com/changed',
    });

    expect(created.status).toBe(200);
    expect(update.status).toBe(404);
    expect(outsiderDelete.status).toBe(404);
    expect(removed.status).toBe(200);
    await expect(removed.json()).resolves.toMatchObject({ id: hook.id, deleted: true });
    expect(adminUpdate.status).toBe(200);
  });

  it('lets maintainers approve and discard staged versions and hides them from members without a grant', async () => {
    const admin = await seedToken('review-admin');
    const packageName = `review-pkg-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));
    const maintainer = await seedMember('review-maintainer', packageName);
    await seedPublishGrant(maintainer, { packageName });
    const outsider = await seedMember('review-outsider', packageName);
    /**
     * Stages a version with the admin token and returns its stage id.
     */
    const stage = async (version: string) => {
      const response = await send(
        admin,
        `/-/stage/package/${packageName}`,
        'POST',
        publishDocument(packageName, version),
      );
      return (await response.json<{ stageId: string }>()).stageId;
    };
    const approveId = await stage('1.1.0');
    const discardId = await stage('1.2.0');

    const hiddenGet = await send(outsider, `/-/stage/${approveId}`, 'GET');
    const hiddenApprove = await send(outsider, `/-/stage/${approveId}/approve`, 'POST');
    const hiddenDiscard = await send(outsider, `/-/stage/${discardId}`, 'DELETE');
    const hiddenList = await (
      await send(outsider, '/-/stage', 'GET')
    ).json<{ total?: number; items?: Array<unknown> }>();
    const approve = await send(maintainer, `/-/stage/${approveId}/approve`, 'POST');
    const discard = await send(maintainer, `/-/stage/${discardId}`, 'DELETE');

    expect(hiddenGet.status).toBe(404);
    expect(hiddenApprove.status).toBe(404);
    expect(hiddenDiscard.status).toBe(404);
    expect(hiddenList.items ?? []).toHaveLength(0);
    expect(approve.status).toBe(201);
    expect(discard.status).toBe(204);
  });

  it('revokes organization grants when the organization is archived', async () => {
    const admin = await seedToken('archived-org-admin');
    const scope = `@archived${crypto.randomUUID().slice(0, 8)}`;
    const packageName = `${scope}/pkg`;
    await seedOrganization(scope);
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));

    const owner = await seedMember('archived-org-owner', packageName);
    await seedPublishGrant(owner, { organizationScope: scope }, { role: 'owner' });

    const beforeTag = await send(
      owner,
      `/-/package/${encodeURIComponent(packageName)}/dist-tags/beta`,
      'PUT',
      '1.0.0',
    );
    expect(beforeTag.status).toBe(200);

    await testEnv.DB.prepare("UPDATE npm_organizations SET status = 'archived' WHERE scope = ?")
      .bind(scope)
      .run();

    const afterTag = await send(
      owner,
      `/-/package/${encodeURIComponent(packageName)}/dist-tags/next`,
      'PUT',
      '1.0.0',
    );
    const afterAccess = await send(
      owner,
      `/-/package/${encodeURIComponent(packageName)}/access`,
      'POST',
      { access: 'private' },
    );
    const afterMfa = await send(
      owner,
      `/-/package/${encodeURIComponent(packageName)}/access`,
      'POST',
      { publish_requires_tfa: true },
    );

    expect(afterTag.status).toBe(403);
    expect(afterAccess.status).toBe(403);
    expect(afterMfa.status).toBe(403);
  });

  it('rejects unauthorized access/publish bodies before parsing and enforces route-specific body caps', async () => {
    const admin = await seedToken('write-caps-admin');
    const packageName = `write-caps-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));

    const reader = await seedToken('write-caps-reader', {
      kind: 'automation',
      scopes: [['read', packageName]],
    });
    await testEnv.DB.prepare('UPDATE npm_tokens SET readonly = 1, can_publish = 0 WHERE name = ?')
      .bind('write-caps-reader')
      .run();

    const oversizedAccess = JSON.stringify({ access: 'private', pad: 'x'.repeat(20 * 1024) });
    const deniedAccess = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/-/package/${encodeURIComponent(packageName)}/access`,
      { method: 'POST', headers: headers(reader), body: oversizedAccess },
    );
    const deniedPublish = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}`,
      { method: 'PUT', headers: headers(reader), body: 'not-valid-json' },
    );
    const invalidPkgPublish = await fetchWithRegistryAuthDisabled(testEnv, '/..bad..', {
      method: 'PUT',
      headers: headers(admin),
      body: 'not-valid-json',
    });

    expect(deniedAccess.status).toBe(403);
    expect(deniedPublish.status).toBe(403);
    expect(invalidPkgPublish.status).toBe(404);

    const tooLargeAccess = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/-/package/${encodeURIComponent(packageName)}/access`,
      { method: 'POST', headers: headers(admin), body: oversizedAccess },
    );
    const tooLargeDistTag = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/-/package/${encodeURIComponent(packageName)}/dist-tags/beta`,
      { method: 'PUT', headers: headers(admin), body: JSON.stringify('1'.repeat(5 * 1024)) },
    );
    const tooLargeUnpublish = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}/-rev/1-rev`,
      {
        method: 'PUT',
        headers: headers(admin),
        body: JSON.stringify({ pad: 'a'.repeat(2 * 1024 * 1024 + 1024) }),
      },
    );

    expect(tooLargeAccess.status).toBe(413);
    expect(tooLargeDistTag.status).toBe(413);
    expect(tooLargeUnpublish.status).toBe(413);
  });

  it('does not leak out-of-scope package MFA policy in denyPackageWrite', async () => {
    const admin = await seedToken('mfa-oracle-admin');
    const allowedPkg = `mfa-oracle-allowed-${crypto.randomUUID()}`;
    const hiddenMfaPkg = `mfa-oracle-hidden-${crypto.randomUUID()}`;
    await put(admin, hiddenMfaPkg, {
      ...publishDocument(hiddenMfaPkg, '1.0.0'),
      access: 'restricted',
    });
    expect(
      (
        await send(admin, `/-/package/${encodeURIComponent(hiddenMfaPkg)}/access`, 'POST', {
          publish_requires_tfa: true,
        })
      ).status,
    ).toBe(200);

    const scopedAdminToken = await seedToken('mfa-oracle-scoped', {
      kind: 'automation',
      ownerRole: 'admin',
      scopes: [
        ['read', allowedPkg],
        ['publish', allowedPkg],
      ],
    });
    const response = await put(scopedAdminToken, hiddenMfaPkg, {
      ...publishDocument(hiddenMfaPkg, '1.0.1'),
    });
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      reason: 'token cannot publish package',
    });
    const audit = await testEnv.DB.prepare(
      "SELECT payload_json FROM audit_logs WHERE event_type = 'npm.package.publish.denied' AND target_id = ? ORDER BY created_at DESC LIMIT 1",
    )
      .bind(hiddenMfaPkg)
      .first<{ payload_json: string }>();
    const auditPayload = Schema.decodeSync(Schema.fromJsonString(Schema.JsonObject))(
      audit?.payload_json ?? '{}',
    );
    expect(auditPayload).toMatchObject({
      reason: 'missing_publish_scope',
    });
  });

  it('records client IP addresses in publish and package visibility audit logs', async () => {
    const admin = await seedToken('audit-ip-admin');
    const packageName = `audit-ip-${crypto.randomUUID()}`;
    const clientIp = '203.0.113.42';
    const published = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}`,
      {
        method: 'PUT',
        headers: { ...headers(admin), 'CF-Connecting-IP': clientIp },
        body: JSON.stringify(publishDocument(packageName, '1.0.0')),
      },
    );
    expect(published.status).toBe(200);

    const changed = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/-/package/${encodeURIComponent(packageName)}/access`,
      {
        method: 'POST',
        headers: { ...headers(admin), 'CF-Connecting-IP': clientIp },
        body: JSON.stringify({ access: 'private' }),
      },
    );
    expect(changed.status).toBe(200);

    const rows = await testEnv.DB.prepare(
      'SELECT event_type, ip_address FROM audit_logs WHERE artifact_name = ? ORDER BY created_at ASC',
    )
      .bind(packageName)
      .all<{ event_type: string; ip_address: string | null }>();
    expect(rows.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event_type: 'npm.package.publish',
          ip_address: clientIp,
        }),
        expect.objectContaining({
          event_type: 'npm.package.visibility.changed',
          ip_address: clientIp,
        }),
      ]),
    );
  });
});
