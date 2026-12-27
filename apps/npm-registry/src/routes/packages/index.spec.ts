import { hashTokenSecret, maskTokenSecret, tokenPrefixForSecret } from '@tarlane/credentials';
import { auditLogs } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { applyD1Migrations } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { Schema } from 'effect';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../env.ts';

import referenceJson from '../../../reference/npm-registry-api.openapi.json';
import { packageArchive } from '../../test/archive.ts';
import { createDb } from '../../test/db.ts';
import { testEnv } from '../../test/env.ts';
import { fetchApi } from '../../test/fetch-api.ts';
import { randomAlphanumeric, seedOidcWorkload, seedOidcWorkloadGrant } from '../../test/oidc.ts';
import {
  fetchApp,
  fetchWithRegistryAuthDisabled,
  fetchWithRegistryAuthRequired,
  registryAuthHeaders,
  seedRegistryTokenOwner,
} from '../../test/registry-auth.ts';
import { runRegistry } from '../../test/run.ts';
import {
  upstreamCacheIdentity,
  upstreamEntityTag,
  upstreamMetadataCacheRequest,
  upstreamTarballCacheKey,
} from '../../upstreams/cache.ts';

type SeededToken = {
  id: string;
  secret: string;
};
type SeededOrganization = {
  id: string;
  slug: string;
  scope: string;
};
type TestVersionDocument = {
  name: string;
  version: string;
  description?: string;
  deprecated?: string;
  _npmUser?: { name: string };
  dist: { tarball: string };
};
type TestPackumentResponse = {
  _rev?: string;
  name: string;
  'dist-tags': Record<string, string>;
  maintainers?: Array<{ name: string }>;
  versions: Record<string, TestVersionDocument>;
};
type ErrorCodeResponse = {
  code: string;
};
type PublishFixtureVersion = {
  name: string;
  version: string;
  description: string;
  keywords: Array<string>;
  license: string;
  _npmUser?: { name: string };
  dist: { tarball: string };
};
type PublishFixtureDocument = {
  _id: string;
  name: string;
  access: 'public' | 'restricted';
  description: string;
  'dist-tags': { latest: string };
  versions: Record<string, PublishFixtureVersion>;
  _attachments: Record<string, { content_type: string; data: string; length: number }>;
};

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
const ReferenceOpenApiDocumentSchema = Schema.Struct({
  paths: Schema.Record(Schema.String, ReferencePathItemSchema),
});
const UnpublishAuditPayloadSchema = Schema.fromJsonString(
  Schema.Struct({
    versions: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
);
const parseJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));
const npmReference = Schema.decodeSync(ReferenceOpenApiDocumentSchema)(referenceJson);

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('package routes', () => {
  it.each([
    ['/{escapedPackageName}', 'put', 'publish', '200'] as const,
    ['/-/package/{package}/trust', 'get', 'getTrustedPublishers', '200'] as const,
    ['/-/package/{package}/trust', 'post', 'configureTrustedPublisher', '200'] as const,
    [
      '/-/package/{package}/trust/{config-uuid}',
      'delete',
      'deleteTrustedPublisher',
      '204',
    ] as const,
  ])(
    'keeps the npm reference package operation %s %s pinned as %s',
    (path, method, operationId, successStatus) => {
      const operation = npmReference.paths[path]?.[method];
      expect(operation?.operationId).toBe(operationId);
      expect(operation?.responses?.[successStatus]).toBeDefined();
    },
  );

  it('returns the npm publish success response shape', async () => {
    const token = await seedRegistryToken('package-route-publisher');
    const packageName = `pkg-route-publish-${crypto.randomUUID()}`;
    const response = await exports.default.fetch(
      `http://localhost/${encodeURIComponent(packageName)}`,
      {
        method: 'PUT',
        body: JSON.stringify(publishDocument(packageName, '1.0.0', ['routeresponse'])),
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
      },
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true });
  });

  it('requires authentication for package visibility and accepts npm restricted access', async () => {
    const token = await seedRegistryToken('package-route-access-admin');
    const packageName = `pkg-route-access-${crypto.randomUUID()}`;
    await publishPackage(
      packageName,
      token,
      `access${crypto.randomUUID().replaceAll('-', '')}`,
      'public',
    );

    const unauthenticatedVisibility = await exports.default.fetch(
      `http://localhost/-/package/${encodeURIComponent(packageName)}/visibility`,
    );
    const restrictedAccess = await exports.default.fetch(
      `http://localhost/-/package/${encodeURIComponent(packageName)}/access`,
      {
        method: 'POST',
        body: JSON.stringify({ access: 'restricted' }),
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
      },
    );

    expect(unauthenticatedVisibility.status).toBe(401);
    expect(restrictedAccess.status).toBe(200);
    await expect(getPackageVisibility(packageName)).resolves.toBe('private');
  });

  it('returns visibility for public packages and readable private packages', async () => {
    const adminToken = await seedRegistryToken('package-route-visibility-admin');
    const reader = await seedRegistryTokenRecord('package-route-visibility-reader', {
      kind: 'automation',
    });
    const publicPackage = `pkg-route-public-${crypto.randomUUID()}`;
    const privatePackage = `pkg-route-private-${crypto.randomUUID()}`;

    await seedPackage(publicPackage, 'public');
    await seedPackage(privatePackage, 'private');
    await seedScope(reader.id, 'package', 'read', privatePackage);

    const publicVisibility = await exports.default.fetch(
      `http://localhost/-/package/${encodeURIComponent(publicPackage)}/visibility`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    const privateVisibility = await exports.default.fetch(
      `http://localhost/-/package/${encodeURIComponent(privatePackage)}/visibility`,
      { headers: { Authorization: `Bearer ${reader.secret}` } },
    );

    expect(publicVisibility.status).toBe(200);
    await expect(publicVisibility.json()).resolves.toEqual({
      [publicPackage]: 'public',
      public: true,
    });
    expect(privateVisibility.status).toBe(200);
    await expect(privateVisibility.json()).resolves.toEqual({
      [privatePackage]: 'private',
      public: false,
    });
  });

  it('rejects malformed visibility package names and unreadable private packages', async () => {
    const adminToken = await seedRegistryToken('package-route-visibility-invalid');
    const deniedToken = await seedRegistryToken('package-route-visibility-denied', {
      kind: 'automation',
    });
    const privatePackage = `pkg-route-private-denied-${crypto.randomUUID()}`;
    await seedPackage(privatePackage, 'private');

    const malformed = await exports.default.fetch('http://localhost/-/package/.hidden/visibility', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const unreadable = await exports.default.fetch(
      `http://localhost/-/package/${encodeURIComponent(privatePackage)}/visibility`,
      { headers: { Authorization: `Bearer ${deniedToken}` } },
    );

    expect(malformed.status).toBe(401);
    await expect(malformed.json()).resolves.toMatchObject({
      type: 'unauthorized',
      code: 'E_AUTH_REQUIRED',
    });
    expect(unreadable.status).toBe(401);
    await expect(unreadable.json()).resolves.toMatchObject({
      type: 'unauthorized',
      code: 'E_AUTH_REQUIRED',
    });
  });

  it('uses the documented visibility denial for package misses', async () => {
    const token = await seedRegistryToken('package-route-visibility-missing');
    const missingPackage = `pkg-route-missing-${crypto.randomUUID()}`;
    const hidden = await fetchWithEnv(
      `/-/package/${encodeURIComponent(missingPackage)}/visibility`,
      { headers: { Authorization: `Bearer ${token}` } },
      { PRIVATE_NOT_FOUND_MODE: 'hide' },
    );
    const revealed = await fetchWithEnv(
      `/-/package/${encodeURIComponent(missingPackage)}/visibility`,
      { headers: { Authorization: `Bearer ${token}` } },
      { PRIVATE_NOT_FOUND_MODE: 'reveal' },
    );

    expect(hidden.status).toBe(401);
    await expect(hidden.json()).resolves.toMatchObject({
      type: 'unauthorized',
      code: 'E_AUTH_REQUIRED',
    });
    expect(revealed.status).toBe(401);
    await expect(revealed.json()).resolves.toMatchObject({
      type: 'unauthorized',
      code: 'E_AUTH_REQUIRED',
    });
  });

  it('normalizes 404 reasons across version, tarball, and dist-tag reads in hide mode', async () => {
    const privatePkg = `pkg-hide-oracle-private-${crypto.randomUUID()}`;
    const missingPkg = `pkg-hide-oracle-missing-${crypto.randomUUID()}`;
    await seedPackage(privatePkg, 'private');
    const unprivileged = await seedRegistryTokenRecord('pkg-hide-oracle-reader', {
      kind: 'automation',
    });
    const authHeaders = { headers: { Authorization: `Bearer ${unprivileged.secret}` } };

    const privateEncoded = encodeURIComponent(privatePkg);
    const missingEncoded = encodeURIComponent(missingPkg);
    const pairs: ReadonlyArray<[string, string]> = [
      [`/${privateEncoded}/1.0.0`, `/${missingEncoded}/1.0.0`],
      [`/${privateEncoded}/%ZZ`, `/${missingEncoded}/%ZZ`],
      [
        `/${privateEncoded}/-/${privateEncoded}-1.0.0.tgz`,
        `/${missingEncoded}/-/${missingEncoded}-1.0.0.tgz`,
      ],
      [`/${privateEncoded}/-/%ZZ`, `/${missingEncoded}/-/%ZZ`],
      [`/-/package/${privateEncoded}/dist-tags`, `/-/package/${missingEncoded}/dist-tags`],
    ];
    await Promise.all(
      pairs.map(async ([privatePath, missingPath]) => {
        const [privateRes, missingRes] = await Promise.all([
          fetchWithEnv(privatePath, authHeaders, { PRIVATE_NOT_FOUND_MODE: 'hide' }),
          fetchWithEnv(missingPath, authHeaders, { PRIVATE_NOT_FOUND_MODE: 'hide' }),
        ]);
        expect(privateRes.status).toBe(404);
        expect(missingRes.status).toBe(404);
        const [privateBody, missingBody] = await Promise.all([
          privateRes.json(),
          missingRes.json(),
        ]);
        expect(privateBody).toEqual(missingBody);
        expect(missingBody).toMatchObject({ error: 'not found', reason: 'not found' });
      }),
    );

    const revealVersion = await fetchWithEnv(
      `/${encodeURIComponent(missingPkg)}/1.0.0`,
      authHeaders,
      { PRIVATE_NOT_FOUND_MODE: 'reveal' },
    );
    const revealTarball = await fetchWithEnv(
      `/${encodeURIComponent(missingPkg)}/-/${encodeURIComponent(missingPkg)}-1.0.0.tgz`,
      authHeaders,
      { PRIVATE_NOT_FOUND_MODE: 'reveal' },
    );
    const revealTags = await fetchWithEnv(
      `/-/package/${encodeURIComponent(missingPkg)}/dist-tags`,
      authHeaders,
      { PRIVATE_NOT_FOUND_MODE: 'reveal' },
    );
    await expect(revealVersion.json()).resolves.toMatchObject({ reason: 'version not found' });
    await expect(revealTarball.json()).resolves.toMatchObject({ reason: 'tarball not found' });
    await expect(revealTags.json()).resolves.toMatchObject({ reason: 'package not found' });
  });

  it('updates package access for public and private transitions', async () => {
    const adminToken = await seedRegistryToken('package-route-access-public');
    const publisher = await seedRegistryTokenRecord('package-route-access-private', {
      kind: 'automation',
    });
    const publicPackage = `pkg-route-access-public-${crypto.randomUUID()}`;
    const privatePackage = `pkg-route-access-private-${crypto.randomUUID()}`;

    await seedPackage(publicPackage, 'private');
    await seedPackage(privatePackage, 'public');
    await seedScope(publisher.id, 'package', 'publish', privatePackage);

    const publicAccess = await exports.default.fetch(
      `http://localhost/-/package/${encodeURIComponent(publicPackage)}/access`,
      {
        method: 'POST',
        body: JSON.stringify({ access: 'public' }),
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
          'User-Agent': 'package-route-spec',
        },
      },
    );
    const privateAccess = await exports.default.fetch(
      `http://localhost/-/package/${encodeURIComponent(privatePackage)}/access`,
      {
        method: 'POST',
        // `npm access set status=private` sends npm's older `restricted` spelling.
        body: JSON.stringify({ access: 'restricted' }),
        headers: {
          Authorization: `Bearer ${publisher.secret}`,
          'Content-Type': 'application/json',
        },
      },
    );

    expect(publicAccess.status).toBe(200);
    await expect(getPackageVisibility(publicPackage)).resolves.toBe('public');
    expect(privateAccess.status).toBe(200);
    await expect(getPackageVisibility(privatePackage)).resolves.toBe('private');
  });

  it('limits an admin-owned automation token to its own packages when making them public', async () => {
    const scoped = await seedRegistryTokenRecord('package-route-access-scoped', {
      kind: 'automation',
    });
    const packageA = `pkg-route-access-a-${crypto.randomUUID()}`;
    const packageB = `pkg-route-access-b-${crypto.randomUUID()}`;
    await seedPackage(packageA, 'private');
    await seedPackage(packageB, 'private');
    await seedScope(scoped.id, 'package', 'publish', packageA);
    const makePublic = (packageName: string) =>
      exports.default.fetch(
        `http://localhost/-/package/${encodeURIComponent(packageName)}/access`,
        {
          method: 'POST',
          body: JSON.stringify({ access: 'public' }),
          headers: { Authorization: `Bearer ${scoped.secret}`, 'Content-Type': 'application/json' },
        },
      );
    const other = await makePublic(packageB);
    const own = await makePublic(packageA);

    expect(other.status).toBe(403);
    await expect(getPackageVisibility(packageB)).resolves.toBe('private');
    expect(own.status).toBe(200);
    await expect(getPackageVisibility(packageA)).resolves.toBe('public');
  });

  it('rejects package access mutations without authentication or valid input', async () => {
    const token = await seedRegistryToken('package-route-access-invalid');
    const packageName = `pkg-route-access-invalid-${crypto.randomUUID()}`;
    await seedPackage(packageName, 'private');

    const unauthenticated = await exports.default.fetch(
      `http://localhost/-/package/${encodeURIComponent(packageName)}/access`,
      {
        method: 'POST',
        body: JSON.stringify({ access: 'public' }),
        headers: { 'Content-Type': 'application/json' },
      },
    );
    const malformedName = await exports.default.fetch('http://localhost/-/package/.hidden/access', {
      method: 'POST',
      body: JSON.stringify({ access: 'public' }),
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
    });
    const invalidJson = await exports.default.fetch(
      `http://localhost/-/package/${encodeURIComponent(packageName)}/access`,
      {
        method: 'POST',
        body: '{',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
      },
    );

    expect(unauthenticated.status).toBe(401);
    expect(malformedName.status).toBe(404);
    expect(invalidJson.status).toBe(400);
    await expect(invalidJson.json()).resolves.toMatchObject({ code: 'E_PUBLISH_INVALID' });
  });

  it('rejects oversized package access bodies before parsing JSON', async () => {
    const token = await seedRegistryToken('package-route-access-oversized');
    const packageName = `pkg-route-access-oversized-${crypto.randomUUID()}`;
    await seedPackage(packageName, 'private');

    const response = await fetchWithEnv(
      `/-/package/${encodeURIComponent(packageName)}/access`,
      {
        method: 'POST',
        body: JSON.stringify({ access: 'private' }),
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': '100',
        },
      },
      { MAX_JSON_BODY_BYTES: '1' },
    );
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ code: 'E_PAYLOAD_TOO_LARGE' });
  });

  it('enforces package access authorization and missing-package failures', async () => {
    const readonlyAdmin = await seedRegistryToken('package-route-access-readonly', { readonly: 1 });
    const adminToken = await seedRegistryToken('package-route-access-missing');
    const packageName = `pkg-route-access-forbidden-${crypto.randomUUID()}`;
    const missingPackage = `pkg-route-access-missing-${crypto.randomUUID()}`;

    await seedPackage(packageName, 'private');

    const forbidden = await exports.default.fetch(
      `http://localhost/-/package/${encodeURIComponent(packageName)}/access`,
      {
        method: 'POST',
        body: JSON.stringify({ access: 'public' }),
        headers: {
          Authorization: `Bearer ${readonlyAdmin}`,
          'Content-Type': 'application/json',
        },
      },
    );
    const missing = await exports.default.fetch(
      `http://localhost/-/package/${encodeURIComponent(missingPackage)}/access`,
      {
        method: 'POST',
        body: JSON.stringify({ access: 'public' }),
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
      },
    );

    expect(forbidden.status).toBe(403);
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toMatchObject({ code: 'E_PACKAGE_NOT_FOUND' });
  });

  it('rejects package publishes without auth malformed names invalid JSON or oversized bodies', async () => {
    const token = await seedRegistryToken('package-route-publish-invalid');
    const packageName = `pkg-route-publish-invalid-${crypto.randomUUID()}`;
    const unauthenticated = await exports.default.fetch(
      `http://localhost/${encodeURIComponent(packageName)}`,
      {
        method: 'PUT',
        body: JSON.stringify(publishDocument(packageName, '1.0.0', ['unauthenticated'])),
        headers: { 'Content-Type': 'application/json' },
      },
    );
    const malformedName = await exports.default.fetch('http://localhost/.hidden', {
      method: 'PUT',
      body: JSON.stringify(publishDocument('.hidden', '1.0.0', ['malformed'])),
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
    });
    const invalidJson = await exports.default.fetch(
      `http://localhost/${encodeURIComponent(packageName)}`,
      {
        method: 'PUT',
        body: '{',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
      },
    );
    const oversized = await fetchWithEnv(
      `/${encodeURIComponent(packageName)}`,
      {
        method: 'PUT',
        body: JSON.stringify(publishDocument(packageName, '1.0.0', ['oversized'])),
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': '100',
        },
      },
      { MAX_JSON_BODY_BYTES: '1' },
    );

    expect(unauthenticated.status).toBe(401);
    expect(malformedName.status).toBe(404);
    expect(invalidJson.status).toBe(400);
    expect(oversized.status).toBe(413);
  });

  it('rejects unauthorized package publishes and validation failures', async () => {
    const deniedToken = await seedRegistryTokenRecord('package-route-publish-denied', {
      kind: 'automation',
      readonly: 1,
    });
    const adminToken = await seedRegistryToken('package-route-publish-validation');
    const deniedPackage = `pkg-route-publish-denied-${crypto.randomUUID()}`;
    const invalidVersionPackage = `pkg-route-publish-invalid-version-${crypto.randomUUID()}`;

    const forbidden = await exports.default.fetch(
      `http://localhost/${encodeURIComponent(deniedPackage)}`,
      {
        method: 'PUT',
        body: JSON.stringify(publishDocument(deniedPackage, '1.0.0', ['denied'])),
        headers: {
          Authorization: `Bearer ${deniedToken.secret}`,
          'Content-Type': 'application/json',
        },
      },
    );
    const invalidVersion = await exports.default.fetch(
      `http://localhost/${encodeURIComponent(invalidVersionPackage)}`,
      {
        method: 'PUT',
        body: JSON.stringify(publishDocument(invalidVersionPackage, '01.0.0', ['invalid-version'])),
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
      },
    );

    expect(forbidden.status).toBe(403);
    expect(invalidVersion.status).toBe(400);
    await expect(invalidVersion.json()).resolves.toMatchObject({ code: 'E_VERSION_INVALID' });

    const db = createDb(testEnv);
    const [auditEvent] = await runSql(
      Sql.rows(
        {
          eventType: auditLogs.fields.eventType,
          packageName: auditLogs.fields.artifactName,
          tokenId: auditLogs.fields.actorTokenId,
          payloadJson: auditLogs.fields.payloadJson,
        },
        db`SELECT "audit_logs"."event_type" AS "eventType",
  "audit_logs"."artifact_name" AS "packageName",
  "audit_logs"."actor_token_id" AS "tokenId",
  "audit_logs"."payload_json" AS "payloadJson"
FROM "audit_logs"
WHERE "audit_logs"."artifact_name" = ${deniedPackage}`,
      ),
    );
    expect(auditEvent).toBeDefined();
    expect(auditEvent).toMatchObject({
      eventType: 'npm.package.publish.denied',
      packageName: deniedPackage,
      tokenId: deniedToken.id,
    });
    expect(parseJson(auditEvent!.payloadJson)).toMatchObject({
      reason: 'publish_not_allowed',
      tokenCanPublish: false,
      tokenKind: 'automation',
      tokenReadonly: true,
    });
  });

  it('publishes and installs a public package owned by an active organization', async () => {
    const token = await seedRegistryToken('package-route-org-publish');
    const organization = await seedOrganization(`org${crypto.randomUUID().replaceAll('-', '')}`);
    const packageName = `${organization.scope}/widget`;
    const publish = await exports.default.fetch(
      `http://localhost/${encodeURIComponent(packageName)}`,
      {
        method: 'PUT',
        body: JSON.stringify(publishDocument(packageName, '1.0.0', ['organization'], 'public')),
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
      },
    );
    const packument = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}`,
      {
        headers: { Accept: 'application/vnd.npm.install-v1+json' },
      },
    );

    expect(publish.status).toBe(200);
    expect(packument.status).toBe(200);
    await expect(packument.json()).resolves.toMatchObject({
      name: packageName,
      'dist-tags': { latest: '1.0.0' },
    });
  });

  it('serves scoped packages through slash-form paths used by lockfiles', async () => {
    const token = await seedRegistryToken('package-route-slash-form');
    const organization = await seedOrganization(`slash${crypto.randomUUID().replaceAll('-', '')}`);
    const packageName = `${organization.scope}/widget`;
    await exports.default.fetch(`http://localhost/${encodeURIComponent(packageName)}`, {
      method: 'PUT',
      body: JSON.stringify(publishDocument(packageName, '1.0.0', ['slash'], 'public')),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    });

    const packument = await fetchWithRegistryAuthDisabled(testEnv, `/${packageName}`);
    const version = await fetchWithRegistryAuthDisabled(testEnv, `/${packageName}/1.0.0`);
    const tarball = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${packageName}/-/widget-1.0.0.tgz`,
    );

    expect(packument.status).toBe(200);
    await expect(packument.json()).resolves.toMatchObject({ name: packageName });
    expect(version.status).toBe(200);
    await expect(version.json()).resolves.toMatchObject({ name: packageName, version: '1.0.0' });
    expect(tarball.status).toBe(200);
  });

  it('rejects scoped package publishes without an owning organization', async () => {
    const token = await seedRegistryTokenRecord('package-route-org-missing');
    const packageName = `@missing${crypto.randomUUID().replaceAll('-', '')}/widget`;
    const response = await exports.default.fetch(
      `http://localhost/${encodeURIComponent(packageName)}`,
      {
        method: 'PUT',
        body: JSON.stringify(publishDocument(packageName, '1.0.0', ['organization'], 'public')),
        headers: {
          Authorization: `Bearer ${token.secret}`,
          'Content-Type': 'application/json',
        },
      },
    );
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ code: 'E_ORGANIZATION_REQUIRED' });

    const db = createDb(testEnv);
    const [auditEvent] = await runSql(
      Sql.rows(
        {
          eventType: auditLogs.fields.eventType,
          packageName: auditLogs.fields.artifactName,
          version: auditLogs.fields.artifactReference,
          tokenId: auditLogs.fields.actorTokenId,
          payloadJson: auditLogs.fields.payloadJson,
        },
        db`SELECT "audit_logs"."event_type" AS "eventType",
  "audit_logs"."artifact_name" AS "packageName",
  "audit_logs"."artifact_reference" AS "version",
  "audit_logs"."actor_token_id" AS "tokenId",
  "audit_logs"."payload_json" AS "payloadJson"
FROM "audit_logs"
WHERE "audit_logs"."artifact_name" = ${packageName}`,
      ),
    );
    expect(auditEvent).toMatchObject({
      eventType: 'npm.package.publish.failure',
      packageName,
      version: '1.0.0',
      tokenId: token.id,
    });
    expect(parseJson(auditEvent!.payloadJson)).toMatchObject({
      errorCode: 'E_ORGANIZATION_REQUIRED',
      errorMessage: 'an active organization is required to publish scoped packages',
    });
  });

  it('maps duplicate package publish activation failures to conflict responses', async () => {
    const token = await seedRegistryToken('package-route-publish-conflict');
    const packageName = `pkg-route-publish-conflict-${crypto.randomUUID()}`;
    const body = JSON.stringify(publishDocument(packageName, '1.0.0', ['conflict']));
    const request = {
      method: 'PUT',
      body,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
    };
    const first = await exports.default.fetch(
      `http://localhost/${encodeURIComponent(packageName)}`,
      request,
    );
    const duplicate = await exports.default.fetch(
      `http://localhost/${encodeURIComponent(packageName)}`,
      request,
    );

    expect(first.status).toBe(200);
    expect(duplicate.status).toBe(409);
    await expect(duplicate.json()).resolves.toMatchObject({ code: 'E_VERSION_EXISTS' });
  });

  it('serves package metadata and tarballs required by npm install', async () => {
    const token = await seedRegistryToken('package-route-install-public');
    const packageName = `pkg-route-install-public-${crypto.randomUUID()}`;
    await publishPackage(
      packageName,
      token,
      `install${crypto.randomUUID().replaceAll('-', '')}`,
      'public',
    );

    const packument = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}`,
      {
        headers: { Accept: 'application/vnd.npm.install-v1+json' },
      },
    );
    const packumentBody = await packument.json<TestPackumentResponse>();
    const packumentEtag = packument.headers.get('ETag');
    const version = requireVersion(packumentBody.versions, '1.0.0');
    const tarballPath = new URL(version.dist.tarball).pathname;
    const expectedTarballBytes = packageArchive(packageName, '1.0.0');

    const cachedPackument = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}`,
      {
        headers: {
          Accept: 'application/vnd.npm.install-v1+json',
          'If-None-Match': packumentEtag ?? '',
        },
      },
    );
    const fullPackument = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}`,
      {
        headers: { 'If-None-Match': packumentEtag ?? '' },
      },
    );
    const versionManifest = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}/latest`,
    );
    const tarball = await fetchWithRegistryAuthDisabled(testEnv, tarballPath);

    expect(packument.status).toBe(200);
    expect(packument.headers.get('Content-Type')).toBe(
      'application/vnd.npm.install-v1+json; charset=utf-8',
    );
    expect(packumentEtag).toMatch(/^"[^"]+-install"$/);
    expect(fullPackument.status).toBe(200);
    expect(fullPackument.headers.get('ETag')).not.toBe(packumentEtag);
    expect(packumentBody).toMatchObject({
      name: packageName,
      'dist-tags': { latest: '1.0.0' },
      versions: {
        '1.0.0': {
          name: packageName,
          version: '1.0.0',
          dist: {
            tarball: `${testEnv.NPM_REGISTRY_PUBLIC_URL}/${encodeURIComponent(packageName)}/-/${encodeURIComponent(
              `${packageName}-1.0.0.tgz`,
            )}`,
          },
        },
      },
    });
    expect(cachedPackument.status).toBe(304);
    expect(versionManifest.status).toBe(200);
    await expect(versionManifest.json()).resolves.toMatchObject({
      name: packageName,
      version: '1.0.0',
      dist: {
        tarball: version.dist.tarball,
      },
    });
    expect(tarball.status).toBe(200);
    expect(tarball.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(tarball.headers.get('Content-Length')).toBe(String(expectedTarballBytes.byteLength));
    await expect(tarball.arrayBuffer()).resolves.toEqual(expectedTarballBytes.buffer);
  });

  it('keeps upstream passthrough disabled by default for package misses', async () => {
    await resetPassthroughConfig();
    const upstreamFetch = vi.fn<() => Promise<Response>>(
      async () => new Response('{}', { status: 200 }),
    );
    vi.stubGlobal('fetch', upstreamFetch);
    const packageName = `pkg-route-passthrough-disabled-${crypto.randomUUID()}`;
    const response = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}`,
    );
    expect(response.status).toBe(404);
    expect(upstreamFetch).not.toHaveBeenCalled();
  });

  it('never falls back to upstream for versions or tarballs of a local package', async () => {
    await enablePassthrough();
    const upstreamFetch = vi.fn<() => Promise<Response>>(async () =>
      Response.json({ name: 'someone-else', version: '9.9.9' }),
    );
    const token = await seedRegistryToken('package-route-local-only');
    const packageName = `pkg-route-local-only-${crypto.randomUUID()}`;
    await publishPackage(
      packageName,
      token,
      `localonly${crypto.randomUUID().replaceAll('-', '')}`,
      'public',
    );
    vi.stubGlobal('fetch', upstreamFetch);

    const version = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}/9.9.9`,
    );
    const tarball = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}/-/${packageName}-9.9.9.tgz`,
    );

    expect(version.status).toBe(404);
    expect(tarball.status).toBe(404);
    expect(upstreamFetch).not.toHaveBeenCalled();
    await resetPassthroughConfig();
  });

  it('falls back to the ordered DB upstreams and rewrites package tarball URLs', async () => {
    await enablePassthrough();
    const packageName = `pkg-route-passthrough-${crypto.randomUUID()}`;
    const tarballName = `${packageName}-1.0.0.tgz`;
    const upstreamFetch = vi.fn<(request: RequestInfo | URL) => Promise<Response>>(
      async (request) => {
        const url = new URL(request instanceof Request ? request.url : String(request));
        expect(url.href).toBe(`https://registry.npmjs.org/${encodeURIComponent(packageName)}`);

        return Response.json({
          name: packageName,
          'dist-tags': { latest: '1.0.0' },
          versions: {
            '1.0.0': {
              name: packageName,
              version: '1.0.0',
              dist: {
                tarball: `https://registry.npmjs.org/${encodeURIComponent(packageName)}/-/${encodeURIComponent(
                  tarballName,
                )}`,
              },
            },
          },
        });
      },
    );
    vi.stubGlobal('fetch', upstreamFetch);

    const response = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}`,
      {
        headers: { Accept: 'application/vnd.npm.install-v1+json' },
      },
    );
    const body = await response.json<TestPackumentResponse>();

    expect(response.status).toBe(200);
    expect(requireVersion(body.versions, '1.0.0').dist.tarball).toBe(
      `${testEnv.NPM_REGISTRY_PUBLIC_URL}/${encodeURIComponent(packageName)}/-/${encodeURIComponent(
        tarballName,
      )}?npm_upstream=npmjs&npm_version=1.0.0`,
    );
    expect(upstreamFetch).toHaveBeenCalledTimes(1);
  });

  it('filters upstream passthrough packuments by release age before rewriting tarball URLs', async () => {
    await enablePassthrough();
    await testEnv.DB.prepare(
      'UPDATE npm_passthrough_settings SET min_release_age_seconds = ? WHERE id = ?',
    )
      .bind(604_800, 'default')
      .run();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-22T12:00:00.000Z'));
    const packageName = `pkg-route-passthrough-filtered-${crypto.randomUUID()}`;
    const oldTarballName = `${packageName}-1.0.0.tgz`;
    const newTarballName = `${packageName}-2.0.0.tgz`;
    const upstreamFetch = vi.fn<
      (request: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(async (request, init) => {
      const upstreamRequest = request instanceof Request ? request : new Request(request, init);
      const url = new URL(upstreamRequest.url);
      expect(url.href).toBe(`https://registry.npmjs.org/${encodeURIComponent(packageName)}`);
      expect(upstreamRequest.headers.get('Accept')).toBe('application/json');
      expect(upstreamRequest.headers.get('If-None-Match')).toBeNull();

      return Response.json(
        {
          name: packageName,
          'dist-tags': { latest: '2.0.0' },
          versions: {
            '1.0.0': {
              name: packageName,
              version: '1.0.0',
              dist: {
                tarball: `https://registry.npmjs.org/${encodeURIComponent(packageName)}/-/${encodeURIComponent(
                  oldTarballName,
                )}`,
              },
            },
            '2.0.0': {
              name: packageName,
              version: '2.0.0',
              dist: {
                tarball: `https://registry.npmjs.org/${encodeURIComponent(packageName)}/-/${encodeURIComponent(
                  newTarballName,
                )}`,
              },
            },
          },
          time: {
            created: '2026-05-01T00:00:00.000Z',
            modified: '2026-05-20T00:00:00.000Z',
            '1.0.0': '2026-05-01T00:00:00.000Z',
            '2.0.0': '2026-05-20T00:00:00.000Z',
          },
        },
        { headers: { ETag: '"upstream-etag"' } },
      );
    });
    vi.stubGlobal('fetch', upstreamFetch);

    const response = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}`,
      {
        headers: {
          Accept: 'application/vnd.npm.install-v1+json',
          'If-None-Match': '"upstream-etag"',
        },
      },
    );
    const body = await response.json<TestPackumentResponse>();

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe(
      'application/vnd.npm.install-v1+json; charset=utf-8',
    );
    expect(body['dist-tags']).toEqual({ latest: '1.0.0' });
    expect(Object.keys(body.versions)).toEqual(['1.0.0']);
    const filteredTarball = requireVersion(body.versions, '1.0.0').dist.tarball;
    expect(filteredTarball).toContain('npm_upstream=npmjs');
    expect(filteredTarball).toContain('npm_version=1.0.0');
    expect(response.headers.get('ETag')).toBeNull();
  });

  it('resolves upstream latest from the filtered packument', async () => {
    await enablePassthrough();
    await testEnv.DB.prepare(
      'UPDATE npm_passthrough_settings SET min_release_age_seconds = ? WHERE id = ?',
    )
      .bind(604_800, 'default')
      .run();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-22T12:00:00.000Z'));
    const packageName = `pkg-route-passthrough-filtered-latest-${crypto.randomUUID()}`;
    const oldTarballName = `${packageName}-1.0.0.tgz`;
    const newTarballName = `${packageName}-2.0.0.tgz`;
    const upstreamFetch = vi.fn<
      (request: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(async (request, init) => {
      const upstreamRequest = request instanceof Request ? request : new Request(request, init);
      const url = new URL(upstreamRequest.url);
      expect(url.href).toBe(`https://registry.npmjs.org/${encodeURIComponent(packageName)}`);
      expect(upstreamRequest.headers.get('Accept')).toBe('application/json');
      expect(upstreamRequest.headers.get('If-None-Match')).toBeNull();

      return Response.json({
        name: packageName,
        'dist-tags': { latest: '2.0.0' },
        versions: {
          '1.0.0': {
            name: packageName,
            version: '1.0.0',
            dist: {
              tarball: `https://registry.npmjs.org/${encodeURIComponent(packageName)}/-/${encodeURIComponent(
                oldTarballName,
              )}`,
            },
          },
          '2.0.0': {
            name: packageName,
            version: '2.0.0',
            dist: {
              tarball: `https://registry.npmjs.org/${encodeURIComponent(packageName)}/-/${encodeURIComponent(
                newTarballName,
              )}`,
            },
          },
        },
        time: {
          created: '2026-05-01T00:00:00.000Z',
          modified: '2026-05-20T00:00:00.000Z',
          '1.0.0': '2026-05-01T00:00:00.000Z',
          '2.0.0': '2026-05-20T00:00:00.000Z',
        },
      });
    });
    vi.stubGlobal('fetch', upstreamFetch);

    const response = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}/latest`,
      {
        headers: { Accept: 'application/vnd.npm.install-v1+json' },
      },
    );
    const body = await response.json<TestVersionDocument>();

    expect(response.status).toBe(200);
    expect(upstreamFetch).toHaveBeenCalledTimes(1);
    expect(body.version).toBe('1.0.0');
    expect(body.dist.tarball).toContain('npm_version=1.0.0');
  });

  it('hides concrete upstream versions younger than the release age', async () => {
    await enablePassthrough();
    await testEnv.DB.prepare(
      'UPDATE npm_passthrough_settings SET min_release_age_seconds = ? WHERE id = ?',
    )
      .bind(604_800, 'default')
      .run();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-22T12:00:00.000Z'));
    const packageName = `pkg-route-passthrough-filtered-version-${crypto.randomUUID()}`;
    const tarballName = `${packageName}-2.0.0.tgz`;
    const upstreamFetch = vi.fn<
      (request: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(async (request, init) => {
      const upstreamRequest = request instanceof Request ? request : new Request(request, init);
      const url = new URL(upstreamRequest.url);
      expect(url.href).toBe(`https://registry.npmjs.org/${encodeURIComponent(packageName)}`);
      expect(upstreamRequest.headers.get('Accept')).toBe('application/json');
      expect(upstreamRequest.headers.get('If-None-Match')).toBeNull();

      return Response.json({
        name: packageName,
        'dist-tags': { latest: '2.0.0' },
        versions: {
          '2.0.0': {
            name: packageName,
            version: '2.0.0',
            dist: {
              tarball: `https://registry.npmjs.org/${encodeURIComponent(packageName)}/-/${encodeURIComponent(
                tarballName,
              )}`,
            },
          },
        },
        time: {
          created: '2026-05-20T00:00:00.000Z',
          modified: '2026-05-20T00:00:00.000Z',
          '2.0.0': '2026-05-20T00:00:00.000Z',
        },
      });
    });
    vi.stubGlobal('fetch', upstreamFetch);

    const response = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}/2.0.0`,
    );
    expect(response.status).toBe(404);
    expect(upstreamFetch).toHaveBeenCalledTimes(1);
  });

  it('advances through ordered upstreams without forwarding registry bearer tokens', async () => {
    await enablePassthrough();
    await testEnv.DB.prepare(
      'UPDATE npm_upstream_registries SET url = ?, sort_order = ? WHERE id = ?',
    )
      .bind('https://first.example.com/', 10, 'npmjs')
      .run();
    await testEnv.DB.prepare(
      `
        INSERT INTO npm_upstream_registries (id, name, url, enabled, sort_order, request_timeout_ms, on_error)
        VALUES (?, ?, ?, 1, ?, 10000, 'stop')
      `,
    )
      .bind('mirror', 'Mirror', 'https://second.example.com/', 20)
      .run();
    const packageName = `pkg-route-passthrough-ordered-${crypto.randomUUID()}`;
    const tarballName = `${packageName}-1.0.0.tgz`;
    const upstreamHosts: Array<string> = [];
    const upstreamFetch = vi.fn<
      (request: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(async (request, init) => {
      const upstreamRequest = request instanceof Request ? request : new Request(request, init);
      const url = new URL(upstreamRequest.url);
      upstreamHosts.push(url.host);
      expect(upstreamRequest.headers.get('Authorization')).toBeNull();

      if (url.host === 'first.example.com') {
        return new Response('not found', { status: 404 });
      }

      return Response.json({
        name: packageName,
        'dist-tags': { latest: '1.0.0' },
        versions: {
          '1.0.0': {
            name: packageName,
            version: '1.0.0',
            dist: {
              tarball: `https://second.example.com/${encodeURIComponent(packageName)}/-/${encodeURIComponent(
                tarballName,
              )}`,
            },
          },
        },
      });
    });
    vi.stubGlobal('fetch', upstreamFetch);

    const response = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}`,
      {
        headers: {
          Accept: 'application/vnd.npm.install-v1+json',
          Authorization: 'Bearer local-registry-token',
        },
      },
    );
    const body = await response.json<TestPackumentResponse>();

    expect(response.status).toBe(200);
    expect(upstreamHosts).toEqual(['first.example.com', 'second.example.com']);
    const rewrittenTarball = new URL(requireVersion(body.versions, '1.0.0').dist.tarball);
    expect(`${rewrittenTarball.origin}${rewrittenTarball.pathname}`).toBe(
      `${testEnv.NPM_REGISTRY_PUBLIC_URL}/${encodeURIComponent(packageName)}/-/${encodeURIComponent(
        tarballName,
      )}`,
    );
    expect(rewrittenTarball.searchParams.get('npm_upstream')).toBe('mirror');
    expect(rewrittenTarball.searchParams.get('npm_version')).toBe('1.0.0');
    expect(rewrittenTarball.searchParams.get('npm_upstream_sig')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('never connects to non-public upstream hosts stored in D1', async () => {
    await enablePassthrough();
    await testEnv.DB.prepare(
      'UPDATE npm_upstream_registries SET url = ?, sort_order = ?, on_error = ? WHERE id = ?',
    )
      .bind('https://registry.internal/', 10, 'continue', 'npmjs')
      .run();
    await testEnv.DB.prepare(
      `
        INSERT INTO npm_upstream_registries (id, name, url, enabled, sort_order, request_timeout_ms, on_error)
        VALUES (?, ?, ?, 1, ?, 10000, 'stop')
      `,
    )
      .bind('mirror', 'Mirror', 'https://second.example.com/', 20)
      .run();
    const packageName = `pkg-route-passthrough-unsafe-${crypto.randomUUID()}`;
    const upstreamHosts: Array<string> = [];
    const upstreamFetch = vi.fn<(request: RequestInfo | URL) => Promise<Response>>(
      async (request) => {
        upstreamHosts.push(
          new URL(request instanceof Request ? request.url : String(request)).host,
        );

        return Response.json({
          name: packageName,
          'dist-tags': { latest: '1.0.0' },
          versions: { '1.0.0': { name: packageName, version: '1.0.0' } },
        });
      },
    );
    vi.stubGlobal('fetch', upstreamFetch);

    const response = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}`,
    );
    expect(response.status).toBe(200);
    expect(upstreamHosts).toEqual(['second.example.com']);
  });

  it('falls back to upstream version manifests and rewrites their tarball URLs', async () => {
    await enablePassthrough();
    const packageName = `pkg-route-passthrough-version-${crypto.randomUUID()}`;
    const tarballName = `${packageName}-1.2.3.tgz`;
    const upstreamFetch = vi.fn<(request: RequestInfo | URL) => Promise<Response>>(
      async (request) => {
        const url = new URL(request instanceof Request ? request.url : String(request));
        expect(url.href).toBe(
          `https://registry.npmjs.org/${encodeURIComponent(packageName)}/latest`,
        );

        return Response.json({
          name: packageName,
          version: '1.2.3',
          dist: {
            tarball: `https://registry.npmjs.org/${encodeURIComponent(packageName)}/-/${encodeURIComponent(tarballName)}`,
          },
        });
      },
    );
    vi.stubGlobal('fetch', upstreamFetch);

    const response = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}/${encodeURIComponent('latest')}`,
    );
    const body = await response.json<TestVersionDocument>();

    expect(response.status).toBe(200);
    expect(body.dist.tarball).toBe(
      `${testEnv.NPM_REGISTRY_PUBLIC_URL}/${encodeURIComponent(packageName)}/-/${encodeURIComponent(
        tarballName,
      )}?npm_upstream=npmjs`,
    );
  });

  it('streams upstream tarballs from the registry selected by the metadata hint', async () => {
    await enablePassthrough();
    const packageName = `pkg-route-passthrough-tarball-${crypto.randomUUID()}`;
    const tarballName = `${packageName}-1.0.0.tgz`;
    const bytes = new TextEncoder().encode('remote tarball bytes');
    const expectedTarballUrl = `https://registry.npmjs.org/${encodeURIComponent(packageName)}/-/${encodeURIComponent(tarballName)}`;
    const requestedUrls: Array<string> = [];
    const upstreamFetch = vi.fn<(request: RequestInfo | URL) => Promise<Response>>(
      async (request) => {
        const url = new URL(request instanceof Request ? request.url : String(request));
        requestedUrls.push(url.href);
        if (url.href !== expectedTarballUrl) {
          return new Response('not found', { status: 404 });
        }

        return new Response(bytes, {
          status: 200,
          headers: {
            'Content-Length': String(bytes.byteLength),
            'Content-Type': 'application/octet-stream',
            ETag: '"remote-tarball"',
          },
        });
      },
    );
    vi.stubGlobal('fetch', upstreamFetch);

    const response = await fetchApp(
      { ...testEnv, REGISTRY_REQUIRE_AUTH: 'false' },
      new Request(
        `http://localhost/${encodeURIComponent(packageName)}/-/${encodeURIComponent(tarballName)}?npm_upstream=npmjs`,
      ),
    );
    expect(requestedUrls[0]).toBe(expectedTarballUrl);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Length')).toBe(String(bytes.byteLength));
    expect(response.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=0, must-revalidate');
    await expect(response.arrayBuffer()).resolves.toEqual(bytes.buffer);
  });

  describe('tarball age', () => {
    it('streams upstream tarballs only when the hinted version passes release age', async () => {
      await enablePassthrough();
      await testEnv.DB.prepare(
        'UPDATE npm_passthrough_settings SET min_release_age_seconds = ? WHERE id = ?',
      )
        .bind(604_800, 'default')
        .run();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-05-22T12:00:00.000Z'));
      const packageName = `pkg-route-passthrough-tarball-age-${crypto.randomUUID()}`;
      const tarballName = `${packageName}-1.0.0.tgz`;
      const bytes = new TextEncoder().encode('old remote tarball bytes');
      const captured = new Map<'metadata' | 'tarball', Headers>();
      const upstreamFetch = vi.fn<
        (request: RequestInfo | URL, init?: RequestInit) => Promise<Response>
      >(async (request, init) => {
        const upstreamRequest = request instanceof Request ? request : new Request(request, init);
        const url = new URL(upstreamRequest.url);
        if (url.pathname === `/${encodeURIComponent(packageName)}`) {
          captured.set('metadata', new Headers(upstreamRequest.headers));

          return Response.json({
            name: packageName,
            'dist-tags': { latest: '1.0.0' },
            versions: {
              '1.0.0': {
                name: packageName,
                version: '1.0.0',
                dist: {
                  tarball: `https://registry.npmjs.org/${encodeURIComponent(packageName)}/-/${encodeURIComponent(
                    tarballName,
                  )}`,
                },
              },
            },
            time: {
              created: '2026-05-01T00:00:00.000Z',
              modified: '2026-05-01T00:00:00.000Z',
              '1.0.0': '2026-05-01T00:00:00.000Z',
            },
          });
        }

        if (
          url.pathname ===
          `/${encodeURIComponent(packageName)}/-/${encodeURIComponent(tarballName)}`
        ) {
          captured.set('tarball', new Headers(upstreamRequest.headers));

          return new Response(bytes, {
            status: 206,
            headers: {
              'Accept-Ranges': 'bytes',
              'Content-Length': String(bytes.byteLength),
              'Content-Range': 'bytes 0-3/10',
              'Content-Type': 'application/octet-stream',
            },
          });
        }

        throw new Error(`unexpected upstream request ${url.href}`);
      });
      vi.stubGlobal('fetch', upstreamFetch);

      const response = await fetchWithRegistryAuthDisabled(
        testEnv,
        `/${encodeURIComponent(packageName)}/-/${encodeURIComponent(tarballName)}?npm_upstream=npmjs&npm_version=1.0.0`,
        {
          headers: {
            Accept: 'application/vnd.npm.install-v1+json',
            'If-None-Match': upstreamEntityTag(await npmjsCacheIdentity(), '"client-etag"'),
            Range: 'bytes=0-3',
          },
        },
      );
      expect(response.status).toBe(206);
      expect(response.headers.get('Accept-Ranges')).toBe('bytes');
      expect(response.headers.get('Content-Range')).toBe('bytes 0-3/10');
      await expect(response.arrayBuffer()).resolves.toEqual(bytes.buffer);
      expect(upstreamFetch).toHaveBeenCalledTimes(2);
      expect(captured.get('metadata')?.get('Accept')).toBe('application/json');
      expect(captured.get('metadata')?.get('Range')).toBeNull();
      expect(captured.get('metadata')?.get('If-None-Match')).toBeNull();
      expect(captured.get('tarball')?.get('Accept')).toBe('application/vnd.npm.install-v1+json');
      expect(captured.get('tarball')?.get('Range')).toBe('bytes=0-3');
      expect(captured.get('tarball')?.get('If-None-Match')).toBe('"client-etag"');
    });

    it('checks release age for lockfile tarball URLs using the version in the filename', async () => {
      await enablePassthrough();
      await testEnv.DB.prepare(
        'UPDATE npm_passthrough_settings SET min_release_age_seconds = ? WHERE id = ?',
      )
        .bind(604_800, 'default')
        .run();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-05-22T12:00:00.000Z'));
      const packageName = `pkg-route-passthrough-lockfile-${crypto.randomUUID()}`;
      const tarballName = `${packageName}-1.0.0.tgz`;
      const upstreamFetch = vi.fn<
        (request: RequestInfo | URL, init?: RequestInit) => Promise<Response>
      >(async (request, init) => {
        const url = new URL(
          (request instanceof Request ? request : new Request(request, init)).url,
        );
        if (url.pathname === `/${encodeURIComponent(packageName)}`) {
          return Response.json({
            name: packageName,
            'dist-tags': { latest: '1.0.0' },
            versions: {
              '1.0.0': {
                name: packageName,
                version: '1.0.0',
                dist: { tarball: `https://registry.npmjs.org/${packageName}/-/${tarballName}` },
              },
            },
            time: { created: '2026-05-01T00:00:00.000Z', '1.0.0': '2026-05-01T00:00:00.000Z' },
          });
        }

        return new Response('tarball bytes', { status: 200 });
      });
      vi.stubGlobal('fetch', upstreamFetch);

      const response = await fetchApp(
        { ...testEnv, REGISTRY_REQUIRE_AUTH: 'false' },
        new Request(`http://localhost/${packageName}/-/${tarballName}`),
      );
      expect(response.status).toBe(200);
      expect(new TextDecoder().decode(await response.arrayBuffer())).toBe('tarball bytes');
    });

    it('blocks direct upstream tarball URLs for young versions', async () => {
      await enablePassthrough();
      await testEnv.DB.prepare(
        'UPDATE npm_passthrough_settings SET min_release_age_seconds = ? WHERE id = ?',
      )
        .bind(604_800, 'default')
        .run();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-05-22T12:00:00.000Z'));
      const packageName = `pkg-route-passthrough-tarball-age-blocked-${crypto.randomUUID()}`;
      const tarballName = `${packageName}-2.0.0.tgz`;
      const upstreamFetch = vi.fn<
        (request: RequestInfo | URL, init?: RequestInit) => Promise<Response>
      >(async (request, init) => {
        const upstreamRequest = request instanceof Request ? request : new Request(request, init);
        const url = new URL(upstreamRequest.url);
        if (url.pathname === `/${encodeURIComponent(packageName)}`) {
          return Response.json({
            name: packageName,
            'dist-tags': { latest: '2.0.0' },
            versions: {
              '2.0.0': {
                name: packageName,
                version: '2.0.0',
                dist: {
                  tarball: `https://registry.npmjs.org/${encodeURIComponent(packageName)}/-/${encodeURIComponent(
                    tarballName,
                  )}`,
                },
              },
            },
            time: {
              created: '2026-05-20T00:00:00.000Z',
              modified: '2026-05-20T00:00:00.000Z',
              '2.0.0': '2026-05-20T00:00:00.000Z',
            },
          });
        }

        throw new Error(`unexpected tarball stream request ${url.href}`);
      });
      vi.stubGlobal('fetch', upstreamFetch);

      const response = await fetchWithRegistryAuthDisabled(
        testEnv,
        `/${encodeURIComponent(packageName)}/-/${encodeURIComponent(tarballName)}?npm_upstream=npmjs&npm_version=2.0.0`,
      );
      expect(response.status).toBe(404);
      expect(upstreamFetch).toHaveBeenCalledTimes(1);
    });

    it.each([404, 500])(
      'cancels the body of a discarded upstream tarball response with status %i',
      async (status) => {
        await enablePassthrough();
        const packageName = `pkg-route-passthrough-discard-${crypto.randomUUID()}`;
        const tarballName = `${packageName}-1.0.0.tgz`;
        const cancelled = { value: false };
        vi.stubGlobal(
          'fetch',
          vi.fn(
            async () =>
              new Response(
                new ReadableStream<Uint8Array>({
                  // An endless body: only cancelling releases it.
                  pull(controller) {
                    controller.enqueue(new Uint8Array(16));
                  },
                  cancel() {
                    cancelled.value = true;
                  },
                }),
                { status },
              ),
          ),
        );

        const response = await fetchWithRegistryAuthDisabled(
          testEnv,
          `/${encodeURIComponent(packageName)}/-/${encodeURIComponent(tarballName)}?npm_upstream=npmjs&npm_version=1.0.0`,
        );
        await response.arrayBuffer();

        expect(cancelled.value).toBe(true);
      },
    );

    it('does not serve a cached upstream tarball that is younger than the release-age policy', async () => {
      await enablePassthrough();
      await testEnv.DB.prepare(
        'UPDATE npm_passthrough_settings SET min_release_age_seconds = ? WHERE id = ?',
      )
        .bind(604_800, 'default')
        .run();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-05-22T12:00:00.000Z'));
      const packageName = `pkg-route-passthrough-cached-age-${crypto.randomUUID()}`;
      const tarballName = `${packageName}-2.0.0.tgz`;
      // Cached before the policy was enabled.
      await testEnv.BUCKET.put(
        upstreamTarballCacheKey(await npmjsCacheIdentity(), packageName, tarballName),
        'cached young bytes',
        { customMetadata: { verified: '1' } },
      );
      const upstreamFetch = vi.fn<
        (request: RequestInfo | URL, init?: RequestInit) => Promise<Response>
      >(async (request, init) => {
        const url = new URL(
          (request instanceof Request ? request : new Request(request, init)).url,
        );
        if (url.pathname === `/${encodeURIComponent(packageName)}`) {
          return Response.json({
            name: packageName,
            'dist-tags': { latest: '2.0.0' },
            versions: { '2.0.0': { name: packageName, version: '2.0.0', dist: {} } },
            time: { created: '2026-05-20T00:00:00.000Z', '2.0.0': '2026-05-20T00:00:00.000Z' },
          });
        }

        throw new Error(`unexpected request ${url.href}`);
      });
      vi.stubGlobal('fetch', upstreamFetch);

      const response = await fetchWithRegistryAuthDisabled(
        testEnv,
        `/${encodeURIComponent(packageName)}/-/${encodeURIComponent(tarballName)}?npm_upstream=npmjs&npm_version=2.0.0`,
      );
      expect(response.status).toBe(404);
      await response.arrayBuffer();
    });

    it('serves a cached tarball from the stale packument when the upstream is down under a release-age policy', async () => {
      await enablePassthrough();
      await testEnv.DB.prepare(
        'UPDATE npm_passthrough_settings SET min_release_age_seconds = ? WHERE id = ?',
      )
        .bind(604_800, 'default')
        .run();
      const packageName = `pkg-route-passthrough-stale-age-${crypto.randomUUID()}`;
      const tarballName = `${packageName}-1.0.0.tgz`;
      await testEnv.BUCKET.put(
        upstreamTarballCacheKey(await npmjsCacheIdentity(), packageName, tarballName),
        'cached old bytes',
        { customMetadata: { verified: '1' } },
      );
      const stale = {
        name: packageName,
        'dist-tags': { latest: '1.0.0' },
        versions: {
          '1.0.0': {
            name: packageName,
            version: '1.0.0',
            dist: {
              tarball: `https://registry.test/${encodeURIComponent(packageName)}/-/${tarballName}`,
            },
          },
        },
        time: { created: '2026-05-01T00:00:00.000Z', '1.0.0': '2026-05-01T00:00:00.000Z' },
      };
      vi.stubGlobal('caches', {
        default: {
          match: async (request: Request) =>
            request.url.includes('/full-aged-604800/')
              ? new Response(JSON.stringify(stale))
              : undefined,
          put: async () => undefined,
        },
      });
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('upstream down', { status: 503 })),
      );

      const response = await fetchWithRegistryAuthDisabled(
        testEnv,
        `/${encodeURIComponent(packageName)}/-/${encodeURIComponent(tarballName)}?npm_upstream=npmjs&npm_version=1.0.0`,
      );
      const unknownVersion = await fetchWithRegistryAuthDisabled(
        testEnv,
        `/${encodeURIComponent(packageName)}/-/${encodeURIComponent(`${packageName}-2.0.0.tgz`)}?npm_upstream=npmjs&npm_version=2.0.0`,
      );

      expect(response.status).toBe(200);
      expect(new TextDecoder().decode(await response.arrayBuffer())).toBe('cached old bytes');
      expect(unknownVersion.status).toBe(502);
      await unknownVersion.arrayBuffer();
    });

    it('does not serve a cached tarball from a packument remembered under a looser release-age policy', async () => {
      await enablePassthrough();
      await testEnv.DB.prepare(
        'UPDATE npm_passthrough_settings SET min_release_age_seconds = ? WHERE id = ?',
      )
        .bind(604_800, 'default')
        .run();
      const packageName = `pkg-route-passthrough-stale-loose-${crypto.randomUUID()}`;
      const tarballName = `${packageName}-1.0.0.tgz`;
      await testEnv.BUCKET.put(
        upstreamTarballCacheKey(await npmjsCacheIdentity(), packageName, tarballName),
        'cached young bytes',
        { customMetadata: { verified: '1' } },
      );
      const stale = {
        name: packageName,
        'dist-tags': { latest: '1.0.0' },
        versions: {
          '1.0.0': {
            name: packageName,
            version: '1.0.0',
            dist: {
              tarball: `https://registry.test/${encodeURIComponent(packageName)}/-/${tarballName}`,
            },
          },
        },
        time: { created: '2026-05-01T00:00:00.000Z', '1.0.0': '2026-05-01T00:00:00.000Z' },
      };
      // Everything remembered under any other policy (one day here, or no policy in the key at all) is
      // present; only the seven-day entry, the current policy's, is absent.
      vi.stubGlobal('caches', {
        default: {
          match: async (request: Request) =>
            request.url.includes('/full-aged') && !request.url.includes('/full-aged-604800/')
              ? new Response(JSON.stringify(stale))
              : undefined,
          put: async () => undefined,
        },
      });
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('upstream down', { status: 503 })),
      );

      const response = await fetchWithRegistryAuthDisabled(
        testEnv,
        `/${encodeURIComponent(packageName)}/-/${encodeURIComponent(tarballName)}?npm_upstream=npmjs&npm_version=1.0.0`,
      );
      expect(response.status).toBe(502);
      await response.arrayBuffer();
    });

    it('does not serve a packument remembered under a looser release-age policy once the policy is tightened', async () => {
      await enablePassthrough();
      await setMinReleaseAge(86_400);
      const packageName = `pkg-route-passthrough-tightened-${crypto.randomUUID()}`;
      const cache = installMemoryCache();
      let upstreamUp = true;
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          upstreamUp
            ? Response.json(agedPackument(packageName))
            : new Response('upstream down', { status: 503 }),
        ),
      );

      const fresh = await fetchWithRegistryAuthDisabled(
        testEnv,
        `/${encodeURIComponent(packageName)}`,
      );
      expect(fresh.status).toBe(200);
      await fresh.arrayBuffer();
      expect(cache.keys().some((key) => key.includes('/full-aged-86400/'))).toBe(true);

      upstreamUp = false;
      // Control: the remembered packument is served during an outage under the policy it was filtered for.
      const sameOutage = await fetchWithRegistryAuthDisabled(
        testEnv,
        `/${encodeURIComponent(packageName)}`,
      );
      expect(sameOutage.status).toBe(200);
      await expect(sameOutage.json<{ name: string }>()).resolves.toMatchObject({
        name: packageName,
      });

      await setMinReleaseAge(604_800);
      const tightened = await fetchWithRegistryAuthDisabled(
        testEnv,
        `/${encodeURIComponent(packageName)}`,
      );
      expect(tightened.status).toBe(502);
      await tightened.arrayBuffer();
    });

    it('serves a cached tarball during an outage from the packument the metadata route remembered under the same policy', async () => {
      await enablePassthrough();
      await setMinReleaseAge(604_800);
      const packageName = `pkg-route-passthrough-roundtrip-${crypto.randomUUID()}`;
      const tarballName = `${packageName}-1.0.0.tgz`;
      await testEnv.BUCKET.put(
        upstreamTarballCacheKey(await npmjsCacheIdentity(), packageName, tarballName),
        'cached round trip bytes',
        { customMetadata: { verified: '1' } },
      );
      installMemoryCache();
      let upstreamUp = true;
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          upstreamUp
            ? Response.json(agedPackument(packageName))
            : new Response('upstream down', { status: 503 }),
        ),
      );

      // The metadata route fetches and remembers the packument; nothing is put into the cache by the test.
      const metadata = await fetchWithRegistryAuthDisabled(
        testEnv,
        `/${encodeURIComponent(packageName)}`,
      );
      expect(metadata.status).toBe(200);
      await metadata.arrayBuffer();

      upstreamUp = false;
      const response = await fetchWithRegistryAuthDisabled(
        testEnv,
        `/${encodeURIComponent(packageName)}/-/${encodeURIComponent(tarballName)}?npm_upstream=npmjs&npm_version=1.0.0`,
      );
      expect(response.status).toBe(200);
      expect(new TextDecoder().decode(await response.arrayBuffer())).toBe(
        'cached round trip bytes',
      );
    });

    it('returns upstream failure when tarball validation metadata fails with onError stop', async () => {
      await enablePassthrough();
      await testEnv.DB.prepare(
        'UPDATE npm_passthrough_settings SET min_release_age_seconds = ? WHERE id = ?',
      )
        .bind(604_800, 'default')
        .run();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-05-22T12:00:00.000Z'));
      const packageName = `pkg-route-passthrough-tarball-age-error-${crypto.randomUUID()}`;
      const tarballName = `${packageName}-1.0.0.tgz`;
      const upstreamFetch = vi.fn<
        (request: RequestInfo | URL, init?: RequestInit) => Promise<Response>
      >(async (request, init) => {
        const upstreamRequest = request instanceof Request ? request : new Request(request, init);
        const url = new URL(upstreamRequest.url);
        if (url.pathname === `/${encodeURIComponent(packageName)}`) {
          return new Response('upstream failed', { status: 500 });
        }

        throw new Error(`unexpected tarball stream request ${url.href}`);
      });
      vi.stubGlobal('fetch', upstreamFetch);

      const response = await fetchWithRegistryAuthDisabled(
        testEnv,
        `/${encodeURIComponent(packageName)}/-/${encodeURIComponent(tarballName)}?npm_upstream=npmjs&npm_version=1.0.0`,
      );
      const body = await response.json<ErrorCodeResponse>();

      expect(response.status).toBe(502);
      expect(body.code).toBe('E_UPSTREAM_FAILED');
      expect(upstreamFetch).toHaveBeenCalledTimes(1);
    });

    it('continues to later upstreams when tarball validation metadata fails with onError continue', async () => {
      await enablePassthrough();
      await testEnv.DB.prepare(
        'UPDATE npm_passthrough_settings SET min_release_age_seconds = ? WHERE id = ?',
      )
        .bind(604_800, 'default')
        .run();
      await testEnv.DB.prepare(
        'UPDATE npm_upstream_registries SET url = ?, sort_order = ?, on_error = ? WHERE id = ?',
      )
        .bind('https://first.example.com/', 10, 'continue', 'npmjs')
        .run();
      await testEnv.DB.prepare(
        `
          INSERT INTO npm_upstream_registries (id, name, url, enabled, sort_order, request_timeout_ms, on_error)
          VALUES (?, ?, ?, 1, ?, 10000, 'stop')
        `,
      )
        .bind('mirror', 'Mirror', 'https://second.example.com/', 20)
        .run();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-05-22T12:00:00.000Z'));
      const packageName = `pkg-route-passthrough-tarball-age-fallback-${crypto.randomUUID()}`;
      const tarballName = `${packageName}-1.0.0.tgz`;
      const bytes = new TextEncoder().encode('fallback tarball bytes');
      const upstreamHosts: Array<string> = [];
      const upstreamFetch = vi.fn<
        (request: RequestInfo | URL, init?: RequestInit) => Promise<Response>
      >(async (request, init) => {
        const upstreamRequest = request instanceof Request ? request : new Request(request, init);
        const url = new URL(upstreamRequest.url);
        upstreamHosts.push(url.host);

        if (url.host === 'first.example.com') {
          return new Response('upstream failed', { status: 500 });
        }

        if (url.pathname === `/${encodeURIComponent(packageName)}`) {
          return Response.json({
            name: packageName,
            'dist-tags': { latest: '1.0.0' },
            versions: {
              '1.0.0': {
                name: packageName,
                version: '1.0.0',
                dist: {
                  tarball: `https://second.example.com/${encodeURIComponent(packageName)}/-/${encodeURIComponent(
                    tarballName,
                  )}`,
                },
              },
            },
            time: {
              created: '2026-05-01T00:00:00.000Z',
              modified: '2026-05-01T00:00:00.000Z',
              '1.0.0': '2026-05-01T00:00:00.000Z',
            },
          });
        }

        if (
          url.pathname ===
          `/${encodeURIComponent(packageName)}/-/${encodeURIComponent(tarballName)}`
        ) {
          return new Response(bytes, {
            status: 200,
            headers: {
              'Content-Length': String(bytes.byteLength),
              'Content-Type': 'application/octet-stream',
            },
          });
        }

        throw new Error(`unexpected upstream request ${url.href}`);
      });
      vi.stubGlobal('fetch', upstreamFetch);

      const response = await fetchApp(
        { ...testEnv, REGISTRY_REQUIRE_AUTH: 'false' },
        new Request(
          `http://localhost/${encodeURIComponent(packageName)}/-/${encodeURIComponent(tarballName)}?npm_version=1.0.0`,
        ),
      );
      expect(response.status).toBe(200);
      await expect(response.arrayBuffer()).resolves.toEqual(bytes.buffer);
      // Metadata from the first upstream fails, then the mirror serves metadata,
      // the tarball, and the version manifest used to verify the cached copy.
      expect(upstreamHosts).toEqual([
        'first.example.com',
        'second.example.com',
        'second.example.com',
        'second.example.com',
      ]);
    });
  });

  it('preserves upstream range tarball responses as partial content', async () => {
    await enablePassthrough();
    const packageName = `pkg-route-passthrough-range-${crypto.randomUUID()}`;
    const tarballName = `${packageName}-1.0.0.tgz`;
    const bytes = new TextEncoder().encode('part');
    const upstreamFetch = vi.fn<
      (request: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(async (request, init) => {
      const upstreamRequest = request instanceof Request ? request : new Request(request, init);
      expect(upstreamRequest.headers.get('Range')).toBe('bytes=0-3');

      return new Response(bytes, {
        status: 206,
        headers: {
          'Accept-Ranges': 'bytes',
          'Content-Length': String(bytes.byteLength),
          'Content-Range': 'bytes 0-3/10',
          'Content-Type': 'application/octet-stream',
        },
      });
    });
    vi.stubGlobal('fetch', upstreamFetch);

    const response = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}/-/${encodeURIComponent(tarballName)}?npm_upstream=npmjs`,
      { headers: { Range: 'bytes=0-3' } },
    );
    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Range')).toBe('bytes 0-3/10');
    expect(response.headers.get('Accept-Ranges')).toBe('bytes');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    await expect(response.arrayBuffer()).resolves.toEqual(bytes.buffer);
  });

  it('serves cached upstream tarballs when the upstream later fails', async () => {
    await enablePassthrough();
    const packageName = `pkg-route-tarball-cache-${crypto.randomUUID()}`;
    const tarballName = `${packageName}-1.0.0.tgz`;
    const bytes = new TextEncoder().encode('cached tarball bytes');
    vi.stubGlobal('fetch', upstreamTarballFetch(bytes, await sha512Integrity(bytes)));

    const first = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${packageName}/-/${tarballName}?npm_upstream=npmjs`,
    );
    expect(new TextDecoder().decode(await first.arrayBuffer())).toBe('cached tarball bytes');
    await vi.waitFor(async () => {
      const keys = await testEnv.BUCKET.list({
        prefix: `npm-cache/tarballs/${await npmjsCacheIdentity()}/`,
      });
      expect(
        keys.objects.some((object) => object.key.endsWith(encodeURIComponent(tarballName))),
      ).toBe(true);
    });

    const failingFetch = vi.fn<() => Promise<Response>>(
      async () => new Response(null, { status: 503 }),
    );
    vi.stubGlobal('fetch', failingFetch);
    const second = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${packageName}/-/${tarballName}?npm_upstream=npmjs`,
    );
    expect(second.status).toBe(200);
    expect(new TextDecoder().decode(await second.arrayBuffer())).toBe('cached tarball bytes');
    expect(failingFetch).not.toHaveBeenCalled();
  });

  it('keeps auth-required passthrough tarballs private on live and cached responses', async () => {
    await enablePassthrough();
    const token = await seedRegistryToken('package-route-private-passthrough');
    const name = `pkg-remote-private-${crypto.randomUUID()}`;
    const tarball = `${name}-1.0.0.tgz`;
    const bytes = new TextEncoder().encode('verified upstream tarball');
    const upstream = vi.fn<(target: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async (target, init) => {
        const req = target instanceof Request ? target : new Request(target, init);
        if (req.headers.has('Range')) {
          return new Response(bytes.slice(0, 4), {
            status: 206,
            headers: { 'Content-Range': `bytes 0-3/${bytes.length}` },
          });
        }

        if (req.headers.get('If-None-Match') === '"remote"') {
          return new Response(null, { status: 304, headers: { ETag: '"remote"' } });
        }

        return new Response(bytes, { headers: { ETag: '"remote"' } });
      },
    );
    vi.stubGlobal('fetch', upstream);
    const path = `/${name}/-/${tarball}?npm_upstream=npmjs`;
    const headers = registryAuthHeaders(token);
    const get = (extra?: Record<string, string>) =>
      fetchWithRegistryAuthRequired(testEnv, path, { headers: { ...headers, ...extra } });

    expect((await fetchWithRegistryAuthRequired(testEnv, path)).status).toBe(401);
    const fresh = await get();
    expect(fresh.status).toBe(200);
    expect(fresh.headers.get('Cache-Control')).toBe('private, max-age=0, must-revalidate');
    const freshTag = fresh.headers.get('ETag') ?? '';
    await fresh.arrayBuffer();

    const revalidated = await get({ 'If-None-Match': freshTag });
    expect(revalidated.status).toBe(304);
    expect(revalidated.headers.get('Cache-Control')).toBe('private, max-age=0, must-revalidate');
    expect(revalidated.headers.get('Vary')).toBe('Authorization');

    const range = await get({ Range: 'bytes=0-3' });
    expect(range.status).toBe(206);
    expect(range.headers.get('Cache-Control')).toBe('no-store');
    await range.arrayBuffer();

    const key = upstreamTarballCacheKey(await npmjsCacheIdentity(), name, tarball);
    await testEnv.BUCKET.put(key, bytes, { customMetadata: { verified: '1' } });
    upstream.mockClear();

    const hit = await get();
    expect(hit.status).toBe(200);
    expect(hit.headers.get('Cache-Control')).toBe('private, max-age=0, must-revalidate');
    const cachedTag = hit.headers.get('ETag') ?? '';
    await hit.arrayBuffer();

    const cachedRevalidation = await get({ 'If-None-Match': cachedTag });
    expect(cachedRevalidation.status).toBe(304);
    expect(cachedRevalidation.headers.get('Cache-Control')).toBe(
      'private, max-age=0, must-revalidate',
    );
    expect((await fetchWithRegistryAuthRequired(testEnv, path)).status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('does not reuse upstream bodies or validators when the URL behind an id changes', async () => {
    await enablePassthrough();
    const name = `pkg-remote-replacement-${crypto.randomUUID()}`;
    const tarball = `${name}-1.0.0.tgz`;
    const tarballPath = `/${name}/-/${tarball}?npm_upstream=npmjs`;
    const cache = installMemoryCache();
    let replacementOnline = false;
    const replacementIfNoneMatch: Array<string | null> = [];
    const upstream = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const { pathname } = new URL(request.url);
        if (pathname.startsWith('/replacement/')) {
          replacementIfNoneMatch.push(request.headers.get('If-None-Match'));
          if (!replacementOnline) {
            return new Response(null, { status: 503 });
          }

          if (pathname.endsWith('.tgz')) {
            return new Response('replacement bytes', { headers: { ETag: '"overlap"' } });
          }

          return Response.json(
            { name, description: 'replacement' },
            { headers: { ETag: '"overlap"' } },
          );
        }

        return Response.json({ name, description: 'original' }, { headers: { ETag: '"overlap"' } });
      },
    );
    vi.stubGlobal('fetch', upstream);

    const source = await fetchWithRegistryAuthDisabled(testEnv, `/${name}`);
    expect(source.status).toBe(200);
    const oldMetadataTag = source.headers.get('ETag') ?? '';
    await source.arrayBuffer();
    await vi.waitFor(() => expect(cache.keys()).toHaveLength(1));

    const oldKey = upstreamTarballCacheKey(await npmjsCacheIdentity(), name, tarball);
    await testEnv.BUCKET.put(oldKey, 'original bytes', { customMetadata: { verified: '1' } });
    const cached = await fetchWithRegistryAuthDisabled(testEnv, tarballPath);
    expect(cached.status).toBe(200);
    const oldTarballTag = cached.headers.get('ETag') ?? '';
    expect(new TextDecoder().decode(await cached.arrayBuffer())).toBe('original bytes');

    await testEnv.DB.prepare('UPDATE npm_upstream_registries SET url = ? WHERE id = ?')
      .bind('https://registry.npmjs.org/replacement/', 'npmjs')
      .run();
    try {
      const unavailable = await fetchWithRegistryAuthDisabled(testEnv, `/${name}`, {
        headers: { 'If-None-Match': oldMetadataTag },
      });
      expect(unavailable.status).toBe(502);
      await unavailable.arrayBuffer();

      replacementOnline = true;
      const metadata = await fetchWithRegistryAuthDisabled(testEnv, `/${name}`, {
        headers: { 'If-None-Match': oldMetadataTag },
      });
      expect(metadata.status).toBe(200);
      expect(metadata.headers.get('ETag')).not.toBe(oldMetadataTag);
      await expect(metadata.json()).resolves.toMatchObject({ description: 'replacement' });

      const content = await fetchWithRegistryAuthDisabled(testEnv, tarballPath, {
        headers: { 'If-None-Match': oldTarballTag },
      });
      expect(content.status).toBe(200);
      expect(content.headers.get('ETag')).not.toBe(oldTarballTag);
      expect(new TextDecoder().decode(await content.arrayBuffer())).toBe('replacement bytes');
      expect(replacementIfNoneMatch.length).toBeGreaterThan(0);
      expect(new Set(replacementIfNoneMatch)).toEqual(new Set([null]));
    } finally {
      await resetPassthroughConfig();
    }
  });

  it('does not cache upstream tarballs whose digest does not match the upstream manifest', async () => {
    await enablePassthrough();
    const packageName = `pkg-route-tarball-tampered-${crypto.randomUUID()}`;
    const tarballName = `${packageName}-1.0.0.tgz`;
    const bytes = new TextEncoder().encode('tampered tarball bytes');
    const upstream = upstreamTarballFetch(
      bytes,
      await sha512Integrity(new TextEncoder().encode('original bytes')),
    );
    vi.stubGlobal('fetch', upstream);

    const response = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${packageName}/-/${tarballName}?npm_upstream=npmjs`,
    );
    expect(new TextDecoder().decode(await response.arrayBuffer())).toBe('tampered tarball bytes');
    await vi.waitFor(() => expect(upstream).toHaveBeenCalledTimes(2));
    await vi.waitFor(async () => {
      const keys = await testEnv.BUCKET.list({
        prefix: `npm-cache/tarballs/${await npmjsCacheIdentity()}/`,
      });
      expect(
        keys.objects.some((object) => object.key.endsWith(encodeURIComponent(tarballName))),
      ).toBe(false);
    });
  });

  it('serves the last good upstream packument while upstreams are failing', async () => {
    await enablePassthrough();
    const packageName = `pkg-route-stale-metadata-${crypto.randomUUID()}`;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ name: packageName, 'dist-tags': { latest: '1.0.0' }, versions: {} }),
      ),
    );
    const fresh = await fetchWithRegistryAuthDisabled(testEnv, `/${packageName}`);
    expect(fresh.status).toBe(200);
    await fresh.text();
    await vi.waitFor(async () => {
      const cached = await caches.default.match(
        upstreamMetadataCacheRequest(await npmjsCacheIdentity(), 'full-raw', packageName),
      );
      expect(cached).toBeDefined();
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 503 })),
    );
    const stale = await fetchWithRegistryAuthDisabled(testEnv, `/${packageName}`);
    expect(stale.status).toBe(200);
    await expect(stale.json()).resolves.toMatchObject({ name: packageName });
  });

  it('queries upstreams with the package name casing the client requested', async () => {
    await enablePassthrough();
    const upstreamFetch = vi.fn<(request: RequestInfo | URL) => Promise<Response>>(
      async (request) => {
        const url = new URL(request instanceof Request ? request.url : String(request));
        expect(url.pathname).toBe('/JSONStream');
        return Response.json({ name: 'JSONStream', 'dist-tags': {}, versions: {} });
      },
    );
    vi.stubGlobal('fetch', upstreamFetch);

    const response = await fetchWithRegistryAuthDisabled(testEnv, '/JSONStream');
    expect(response.status).toBe(200);
    expect(upstreamFetch).toHaveBeenCalledTimes(1);
  });

  it('never proxies scopes claimed by a local organization or package', async () => {
    await enablePassthrough();
    const organization = await seedOrganization(`owned${crypto.randomUUID().slice(0, 8)}`);
    const upstreamFetch = vi.fn<() => Promise<Response>>(async () =>
      Response.json({ name: 'evil' }),
    );
    vi.stubGlobal('fetch', upstreamFetch);

    const metadata = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(`${organization.scope}/not-published`)}`,
    );
    const tarball = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(`${organization.scope}/not-published`)}/-/not-published-1.0.0.tgz`,
    );

    expect(metadata.status).toBe(404);
    expect(tarball.status).toBe(404);
    expect(upstreamFetch).not.toHaveBeenCalled();
  });

  it('keeps disabled dedicated scopes out of general metadata and tarball lookups', async () => {
    await enablePassthrough();
    const scope = '@reserved-disabled';
    const name = `${scope}/widget`;
    await testEnv.DB.prepare(
      'INSERT INTO npm_upstream_registries (id, name, url, enabled, sort_order, scopes_json) VALUES (?, ?, ?, ?, ?, ?)',
    )
      .bind(
        'disabled-scope',
        'Disabled',
        'https://dedicated.example/',
        0,
        1,
        JSON.stringify([scope]),
      )
      .run();
    const upstream = vi.fn<() => Promise<Response>>(async () => Response.json({ name }));
    vi.stubGlobal('fetch', upstream);

    const packument = await fetchWithRegistryAuthDisabled(testEnv, `/${encodeURIComponent(name)}`);
    const tarball = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(name)}/-/widget-1.0.0.tgz?npm_upstream=npmjs`,
    );
    expect(packument.status).toBe(404);
    expect(tarball.status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('does not call upstream metadata when a local package exists', async () => {
    await enablePassthrough();
    const token = await seedRegistryToken('package-route-passthrough-local');
    const packageName = `pkg-route-passthrough-local-${crypto.randomUUID()}`;
    await publishPackage(
      packageName,
      token,
      `local${crypto.randomUUID().replaceAll('-', '')}`,
      'public',
    );
    const upstreamFetch = vi.fn<() => Promise<Response>>(async () =>
      Response.json({ name: packageName }),
    );
    vi.stubGlobal('fetch', upstreamFetch);

    const response = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}`,
    );
    const body = await response.json<TestPackumentResponse>();

    expect(response.status).toBe(200);
    expect(body.versions['1.0.0']).toMatchObject({ name: packageName, version: '1.0.0' });
    expect(upstreamFetch).not.toHaveBeenCalled();
  });

  it('does not call upstreams for missing private package versions or tarballs', async () => {
    await enablePassthrough();
    const reader = await seedRegistryTokenRecord('package-route-passthrough-private-reader', {
      kind: 'automation',
    });
    const packageName = `pkg-route-passthrough-private-${crypto.randomUUID()}`;
    const tarballName = `${packageName}-1.0.0.tgz`;
    await seedPackage(packageName, 'private');
    await seedScope(reader.id, 'package', 'read', packageName);
    const upstreamFetch = vi.fn<() => Promise<Response>>(async () =>
      Response.json({ name: packageName }),
    );
    vi.stubGlobal('fetch', upstreamFetch);

    const version = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}/${encodeURIComponent('1.0.0')}`,
      { headers: registryAuthHeaders(reader) },
    );
    const tarball = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}/-/${encodeURIComponent(tarballName)}`,
      { headers: registryAuthHeaders(reader) },
    );

    expect(version.status).toBe(404);
    expect(tarball.status).toBe(404);
    expect(upstreamFetch).not.toHaveBeenCalled();
  });

  it('requires a valid registry bearer token for public metadata and tarballs when registry auth is enabled', async () => {
    const token = await seedRegistryToken('package-route-private-mode');
    const packageName = `pkg-route-private-mode-${crypto.randomUUID()}`;
    await publishPackage(
      packageName,
      token,
      `privatemode${crypto.randomUUID().replaceAll('-', '')}`,
      'public',
    );

    const unauthenticatedPackument = await fetchWithRegistryAuthRequired(
      testEnv,
      `/${encodeURIComponent(packageName)}`,
      {
        headers: { Accept: 'application/vnd.npm.install-v1+json' },
      },
    );
    const authenticatedPackument = await fetchWithRegistryAuthRequired(
      testEnv,
      `/${encodeURIComponent(packageName)}`,
      {
        headers: {
          ...registryAuthHeaders(token),
          Accept: 'application/vnd.npm.install-v1+json',
        },
      },
    );
    const body = await authenticatedPackument.json<TestPackumentResponse>();
    const tarballPath = new URL(requireVersion(body.versions, '1.0.0').dist.tarball).pathname;
    const unauthenticatedTarball = await fetchWithRegistryAuthRequired(testEnv, tarballPath);
    const authenticatedTarball = await fetchWithRegistryAuthRequired(testEnv, tarballPath, {
      headers: registryAuthHeaders(token),
    });

    expect(unauthenticatedPackument.status).toBe(401);
    await expect(unauthenticatedPackument.json()).resolves.toMatchObject({
      code: 'E_AUTH_REQUIRED',
    });
    expect(authenticatedPackument.status).toBe(200);
    expect(unauthenticatedTarball.status).toBe(401);
    expect(authenticatedTarball.status).toBe(200);
  });

  it('requires readable package tokens for private metadata and tarballs', async () => {
    const adminToken = await seedRegistryToken('package-route-install-private-admin');
    const reader = await seedRegistryTokenRecord('package-route-install-private-reader', {
      kind: 'automation',
    });
    const deniedToken = await seedRegistryToken('package-route-install-private-denied', {
      kind: 'automation',
    });
    const packageName = `pkg-route-install-private-${crypto.randomUUID()}`;
    await publishPackage(
      packageName,
      adminToken,
      `installprivate${crypto.randomUUID().replaceAll('-', '')}`,
      'restricted',
    );
    await seedScope(reader.id, 'package', 'read', packageName);

    const unauthenticatedPackument = await exports.default.fetch(
      `http://localhost/${encodeURIComponent(packageName)}`,
    );
    const forbiddenPackument = await exports.default.fetch(
      `http://localhost/${encodeURIComponent(packageName)}`,
      {
        headers: { Authorization: `Bearer ${deniedToken}` },
      },
    );
    const revealedPackument = await fetchWithEnv(
      `/${encodeURIComponent(packageName)}`,
      { headers: { Authorization: `Bearer ${deniedToken}` } },
      { PRIVATE_NOT_FOUND_MODE: 'reveal' },
    );
    const readablePackument = await exports.default.fetch(
      `http://localhost/${encodeURIComponent(packageName)}`,
      {
        headers: { Authorization: `Bearer ${reader.secret}` },
      },
    );
    const readableBody = await readablePackument.json<TestPackumentResponse>();
    const tarballPath = new URL(requireVersion(readableBody.versions, '1.0.0').dist.tarball)
      .pathname;
    const unauthenticatedTarball = await exports.default.fetch(`http://localhost${tarballPath}`);
    const readableTarball = await exports.default.fetch(`http://localhost${tarballPath}`, {
      headers: { Authorization: `Bearer ${reader.secret}` },
    });

    expect(unauthenticatedPackument.status).toBe(401);
    // Hide mode answers like a missing package; reveal mode keeps the 403.
    expect(forbiddenPackument.status).toBe(404);
    expect(revealedPackument.status).toBe(403);
    expect(readablePackument.status).toBe(200);
    expect(unauthenticatedTarball.status).toBe(401);
    expect(readableTarball.status).toBe(200);
  });

  it('supports npm dist-tag ls, add, and rm for publish-capable tokens', async () => {
    const token = await seedRegistryToken('package-route-dist-tags');
    const packageName = `pkg-route-dist-tags-${crypto.randomUUID()}`;
    await publishPackage(
      packageName,
      token,
      `tags${crypto.randomUUID().replaceAll('-', '')}`,
      'public',
    );
    const tagPath = `/-/package/${encodeURIComponent(packageName)}/dist-tags`;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const added = await exports.default.fetch(`http://localhost${tagPath}/beta`, {
      method: 'PUT',
      headers,
      body: JSON.stringify('1.0.0'),
    });
    const listed = await fetchWithRegistryAuthDisabled(testEnv, tagPath);
    const missingVersion = await exports.default.fetch(`http://localhost${tagPath}/next`, {
      method: 'PUT',
      headers,
      body: JSON.stringify('9.9.9'),
    });
    const removeLatest = await exports.default.fetch(`http://localhost${tagPath}/latest`, {
      method: 'DELETE',
      headers,
    });
    const removed = await exports.default.fetch(`http://localhost${tagPath}/beta`, {
      method: 'DELETE',
      headers,
    });
    const afterRemoval = await fetchWithRegistryAuthDisabled(testEnv, tagPath);

    expect(added.status).toBe(200);
    await expect(listed.json()).resolves.toEqual({ beta: '1.0.0', latest: '1.0.0' });
    expect(missingVersion.status).toBe(404);
    expect(removeLatest.status).toBe(400);
    expect(removed.status).toBe(200);
    await expect(afterRemoval.json()).resolves.toEqual({ latest: '1.0.0' });
  });

  it('returns the summary of the release selected by a CLI latest tag change', async () => {
    const token = await seedRegistryToken('package-route-latest-summary');
    const packageName = `pkg-latest-summary-${crypto.randomUUID()}`;
    const packagePath = `/${encodeURIComponent(packageName)}`;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const publishVersion = async (version: string) => {
      const document = publishDocument(packageName, version, [`release-${version}`]);
      document.description = `Summary for ${version}`;
      requireVersion(document.versions, version).description = document.description;
      const published = await exports.default.fetch(`http://localhost${packagePath}`, {
        method: 'PUT',
        headers,
        body: JSON.stringify(document),
      });
      expect(published.status).toBe(200);
    };
    await publishVersion('1.0.0');
    await publishVersion('2.0.0');

    const set = await exports.default.fetch(
      `http://localhost/-/package/${encodeURIComponent(packageName)}/dist-tags/latest`,
      { method: 'PUT', headers, body: JSON.stringify('1.0.0') },
    );
    expect(set.status).toBe(200);
    const packument = await fetchWithRegistryAuthDisabled(testEnv, packagePath);
    await expect(packument.json()).resolves.toMatchObject({
      description: 'Summary for 1.0.0',
      'dist-tags': { latest: '1.0.0' },
      keywords: ['release-1.0.0'],
    });
    const version = await fetchWithRegistryAuthDisabled(testEnv, `${packagePath}/latest`);
    await expect(version.json()).resolves.toMatchObject({
      version: '1.0.0',
      description: 'Summary for 1.0.0',
    });
    const audit = await testEnv.DB.prepare(
      "SELECT actor_type AS actorType, artifact_reference AS reference FROM audit_logs WHERE event_type = 'npm.package.dist_tag.set' AND artifact_name = ?",
    )
      .bind(packageName)
      .first();
    expect(audit).toEqual({ actorType: 'token', reference: '1.0.0' });
  });

  it('rejects dist-tag changes from tokens without publish rights', async () => {
    const publisher = await seedRegistryToken('package-route-dist-tags-owner');
    const packageName = `pkg-route-dist-tags-denied-${crypto.randomUUID()}`;
    await publishPackage(
      packageName,
      publisher,
      `denied${crypto.randomUUID().replaceAll('-', '')}`,
      'public',
    );
    const reader = await seedRegistryTokenRecord('package-route-dist-tags-reader', {
      canPublish: 0,
    });
    const response = await exports.default.fetch(
      `http://localhost/-/package/${encodeURIComponent(packageName)}/dist-tags/beta`,
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${reader.secret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify('1.0.0'),
      },
    );
    expect(response.status).toBe(403);
  });

  it('applies npm deprecate packument updates without republishing', async () => {
    const token = await seedRegistryToken('package-route-deprecate');
    const packageName = `pkg-route-deprecate-${crypto.randomUUID()}`;
    await publishPackage(
      packageName,
      token,
      `deprecate${crypto.randomUUID().replaceAll('-', '')}`,
      'public',
    );
    const packumentResponse = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}?write=true`,
    );
    const packument = await packumentResponse.json<TestPackumentResponse>();
    requireVersion(packument.versions, '1.0.0').deprecated = 'use something else';

    const deprecate = await exports.default.fetch(
      `http://localhost/${encodeURIComponent(packageName)}`,
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(packument),
      },
    );
    const abbreviated = await fetchWithRegistryAuthDisabled(
      testEnv,
      `/${encodeURIComponent(packageName)}`,
      {
        headers: { Accept: 'application/vnd.npm.install-v1+json' },
      },
    );
    const stale = await exports.default.fetch(
      `http://localhost/${encodeURIComponent(packageName)}`,
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(packument),
      },
    );

    expect(deprecate.status).toBe(200);
    await expect(abbreviated.json()).resolves.toMatchObject({
      versions: { '1.0.0': { deprecated: 'use something else' } },
    });
    expect(stale.status).toBe(409);
  });

  it('records the publishing token as _npmUser and default maintainer', async () => {
    const token = await seedRegistryToken('package-route-publisher');
    const packageName = `pkg-route-publisher-${crypto.randomUUID()}`;
    const document = publishDocument(packageName, '1.0.0', ['publisher']);
    requireVersion(document.versions, '1.0.0')._npmUser = { name: 'someone-else' };
    const published = await exports.default.fetch(
      `http://localhost/${encodeURIComponent(packageName)}`,
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(document),
      },
    );
    const packument = await (
      await fetchWithRegistryAuthDisabled(testEnv, `/${encodeURIComponent(packageName)}`)
    ).json<TestPackumentResponse>();

    expect(published.status).toBe(200);
    expect(requireVersion(packument.versions, '1.0.0')._npmUser).toEqual({
      name: 'package-route-publisher',
    });
    expect(packument.maintainers).toEqual([{ name: 'package-route-publisher' }]);
  });

  it('unpublishes one version the way npm unpublish pkg@version does', async () => {
    const token = await seedRegistryToken('package-route-unpublish-version');
    const packageName = `pkg-route-unpublish-${crypto.randomUUID()}`;
    const packagePath = `/${encodeURIComponent(packageName)}`;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    await publishPackage(
      packageName,
      token,
      `unpublish${crypto.randomUUID().replaceAll('-', '')}`,
      'public',
    );
    const second = await exports.default.fetch(`http://localhost${packagePath}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(publishDocument(packageName, '1.1.0', ['unpublish'])),
    });
    expect(second.status).toBe(200);

    const packument = await (
      await fetchWithRegistryAuthDisabled(testEnv, `${packagePath}?write=true`)
    ).json<TestPackumentResponse>();
    delete packument.versions['1.1.0'];
    packument['dist-tags'] = { latest: '1.0.0' };
    const stale = await exports.default.fetch(`http://localhost${packagePath}/-rev/0-stale`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(packument),
    });
    const unpublished = await exports.default.fetch(
      `http://localhost${packagePath}/-rev/${packument._rev}`,
      {
        method: 'PUT',
        headers,
        body: JSON.stringify(packument),
      },
    );
    const after = await (
      await fetchWithRegistryAuthDisabled(testEnv, `${packagePath}?write=true`)
    ).json<TestPackumentResponse>();
    const tarballPath = `${packagePath}/-/${packageName}-1.1.0.tgz`;
    const tarballDelete = await exports.default.fetch(
      `http://localhost${tarballPath}/-rev/${after._rev}`,
      {
        method: 'DELETE',
        headers,
      },
    );
    const activeTarballDelete = await exports.default.fetch(
      `http://localhost${packagePath}/-/${packageName}-1.0.0.tgz/-rev/${after._rev}`,
      { method: 'DELETE', headers },
    );
    const tarball = await fetchWithRegistryAuthDisabled(testEnv, tarballPath);
    const republish = await exports.default.fetch(`http://localhost${packagePath}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(publishDocument(packageName, '1.1.0', ['unpublish'])),
    });
    const audit = await runSql(
      Sql.rows(
        { payloadJson: auditLogs.fields.payloadJson },
        createDb(testEnv)`SELECT "audit_logs"."payload_json" AS "payloadJson"
FROM "audit_logs"
WHERE "audit_logs"."event_type" = ${'npm.package.unpublish'}`,
      ),
    );

    expect(stale.status).toBe(409);
    expect(unpublished.status).toBe(200);
    expect(Object.keys(after.versions)).toEqual(['1.0.0']);
    expect(after['dist-tags']).toEqual({ latest: '1.0.0' });
    expect(after._rev).not.toBe(packument._rev);
    expect(tarballDelete.status).toBe(200);
    expect(activeTarballDelete.status).toBe(409);
    expect(tarball.status).toBe(404);
    expect(republish.status).toBe(409);
    expect(
      audit.map((row) => Schema.decodeSync(UnpublishAuditPayloadSchema)(row.payloadJson).versions),
    ).toContainEqual(['1.1.0']);
  });

  it('unpublishes a whole package the way npm unpublish --force does', async () => {
    const token = await seedRegistryToken('package-route-unpublish-package');
    const reader = await seedRegistryTokenRecord('package-route-unpublish-reader', {
      canPublish: 0,
    });
    const packageName = `pkg-route-unpublish-all-${crypto.randomUUID()}`;
    const packagePath = `/${encodeURIComponent(packageName)}`;
    await publishPackage(
      packageName,
      token,
      `unpublishall${crypto.randomUUID().replaceAll('-', '')}`,
      'public',
    );
    const { _rev: rev } = await (
      await fetchWithRegistryAuthDisabled(testEnv, `${packagePath}?write=true`)
    ).json<{ _rev: string }>();
    const denied = await exports.default.fetch(`http://localhost${packagePath}/-rev/${rev}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${reader.secret}` },
    });
    const unpublished = await exports.default.fetch(`http://localhost${packagePath}/-rev/${rev}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    const after = await fetchWithRegistryAuthDisabled(testEnv, packagePath);
    const tarball = await fetchWithRegistryAuthDisabled(
      testEnv,
      `${packagePath}/-/${packageName}-1.0.0.tgz`,
    );
    const quarantined = await testEnv.BUCKET.list({ prefix: 'quarantine/' });

    expect(denied.status).toBe(403);
    expect(unpublished.status).toBe(200);
    expect(after.status).toBe(404);
    await expect(after.json()).resolves.toMatchObject({
      error: 'package has no published versions',
    });
    expect(tarball.status).toBe(404);
    expect(quarantined.objects.some((object) => object.key.includes(packageName))).toBe(true);
  });

  it('revokes live OIDC sessions of workloads granted on a fully unpublished package', async () => {
    const token = await seedRegistryToken('package-route-unpublish-sessions');
    const packageName = `pkg-route-unpublish-sessions-${crypto.randomUUID()}`;
    const packagePath = `/${encodeURIComponent(packageName)}`;
    await publishPackage(
      packageName,
      token,
      `unpubsess${crypto.randomUUID().replaceAll('-', '')}`,
      'public',
    );
    const granted = await seedRandomGithubWorkload();
    const other = await seedRandomGithubWorkload();
    await seedOidcWorkloadGrant(testEnv, { workloadId: granted, packageName });
    const grantedSession = await seedLiveOidcSession(granted);
    const otherSession = await seedLiveOidcSession(other);
    const { _rev: rev } = await (
      await fetchWithRegistryAuthDisabled(testEnv, `${packagePath}?write=true`)
    ).json<{ _rev: string }>();
    const unpublished = await exports.default.fetch(`http://localhost${packagePath}/-rev/${rev}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(unpublished.status).toBe(200);
    await expect(tokenRevokedAt(grantedSession)).resolves.not.toBeNull();
    await expect(tokenRevokedAt(otherSession)).resolves.toBeNull();
  });

  it('does not answer 304 for a fully unpublished package', async () => {
    const token = await seedRegistryToken('package-route-unpublished-304');
    const packageName = `pkg-route-unpublished-304-${crypto.randomUUID()}`;
    const packagePath = `/${encodeURIComponent(packageName)}`;
    await publishPackage(
      packageName,
      token,
      `unpub304${crypto.randomUUID().replaceAll('-', '')}`,
      'public',
    );
    const live = await fetchWithRegistryAuthDisabled(testEnv, packagePath);
    const etag = live.headers.get('ETag') ?? '';
    const revalidated = await fetchWithRegistryAuthDisabled(testEnv, packagePath, {
      headers: { 'If-None-Match': etag },
    });
    const { _rev: rev } = await (
      await fetchWithRegistryAuthDisabled(testEnv, `${packagePath}?write=true`)
    ).json<{ _rev: string }>();
    await exports.default.fetch(`http://localhost${packagePath}/-rev/${rev}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });

    const staleEtag = await fetchWithRegistryAuthDisabled(testEnv, packagePath, {
      headers: { 'If-None-Match': etag },
    });
    const wildcard = await fetchWithRegistryAuthDisabled(testEnv, packagePath, {
      headers: { 'If-None-Match': '*' },
    });

    expect(revalidated.status).toBe(304);
    expect(staleEtag.status).toBe(404);
    expect(wildcard.status).toBe(404);
  });

  describe('dist-tag ls for upstream-only packages', () => {
    it('lists the upstream dist-tags', async () => {
      await enablePassthrough();
      const packageName = `pkg-route-upstream-tags-${crypto.randomUUID()}`;
      const upstreamFetch = vi.fn<
        (request: RequestInfo | URL, init?: RequestInit) => Promise<Response>
      >(async (request, init) => {
        const upstreamRequest = request instanceof Request ? request : new Request(request, init);
        expect(upstreamRequest.headers.get('If-None-Match')).toBeNull();
        return Response.json(upstreamDistTagsPackument(packageName), {
          headers: { ETag: '"up"', 'Cache-Control': 'max-age=300' },
        });
      });
      vi.stubGlobal('fetch', upstreamFetch);

      const response = await fetchWithRegistryAuthDisabled(
        testEnv,
        `/-/package/${encodeURIComponent(packageName)}/dist-tags`,
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ latest: '2.0.0', next: '3.0.0-rc.1' });
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('ETag')).toBeNull();
    });

    it('applies the release-age filter', async () => {
      await enablePassthrough();
      await testEnv.DB.prepare(
        'UPDATE npm_passthrough_settings SET min_release_age_seconds = ? WHERE id = ?',
      )
        .bind(604_800, 'default')
        .run();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-05-22T12:00:00.000Z'));
      const packageName = `pkg-route-upstream-tags-age-${crypto.randomUUID()}`;
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json(upstreamDistTagsPackument(packageName))),
      );

      const response = await fetchWithRegistryAuthDisabled(
        testEnv,
        `/-/package/${encodeURIComponent(packageName)}/dist-tags`,
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ latest: '2.0.0' });
    });

    it('does not consult upstreams for locally owned scopes and keeps writes 404', async () => {
      await enablePassthrough();
      const organization = await seedOrganization(`tags${crypto.randomUUID().slice(0, 8)}`);
      const upstreamFetch = vi.fn<() => Promise<Response>>(async () =>
        Response.json({ name: 'evil' }),
      );
      vi.stubGlobal('fetch', upstreamFetch);
      const owned = `${organization.scope}/not-published`;
      const token = await seedRegistryToken('package-route-upstream-tags-put');

      const listed = await fetchWithRegistryAuthDisabled(
        testEnv,
        `/-/package/${encodeURIComponent(owned)}/dist-tags`,
      );
      const put = await exports.default.fetch(
        `http://localhost/-/package/${encodeURIComponent('some-upstream-only-pkg')}/dist-tags/beta`,
        {
          method: 'PUT',
          body: JSON.stringify('1.0.0'),
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        },
      );

      expect(listed.status).toBe(404);
      expect(put.status).toBe(404);
      expect(upstreamFetch).not.toHaveBeenCalled();
    });
  });

  it('does not expose token management, admin, or purge registry routes', async () => {
    const token = await seedRegistryToken('package-route-removed-routes');
    const removedRoutes = [
      ['POST', '/-/admin/events'],
      ['GET', '/-/admin/events'],
      ['GET', '/-/admin/publish-attempts'],
      ['POST', '/-/admin/maintenance/publish-cleanup'],
      ['POST', '/-/admin/packages/pkg/purge'],
    ] as const;
    const responses = await Promise.all(
      removedRoutes.map(async ([method, path]) => ({
        method,
        path,
        response: await exports.default.fetch(`http://localhost${path}`, {
          method,
          headers: registryAuthHeaders(token),
        }),
      })),
    );
    for (const { method, path, response } of responses) {
      expect(response.status, `${method} ${path}`).toBe(404);
    }
  });
});

function requireVersion<T>(versions: Record<string, T>, version: string): T {
  const entry = versions[version];
  if (entry === undefined) {
    throw new Error(`Expected version ${version} to exist`);
  }

  return entry;
}

function seedRandomGithubWorkload(): Promise<string> {
  return seedOidcWorkload(testEnv, {
    provider: 'github',
    claims: { repository: `acme/${randomAlphanumeric(10)}` },
    subjectOwnerId: randomAlphanumeric(8),
    subjectId: randomAlphanumeric(8),
    audience: testEnv.OIDC_AUDIENCE,
  });
}

function upstreamDistTagsPackument(packageName: string) {
  return {
    name: packageName,
    'dist-tags': { latest: '2.0.0', next: '3.0.0-rc.1' },
    versions: {
      '2.0.0': {
        name: packageName,
        version: '2.0.0',
        dist: { tarball: 'https://registry.npmjs.org/x/-/x-2.0.0.tgz' },
      },
      '3.0.0-rc.1': {
        name: packageName,
        version: '3.0.0-rc.1',
        dist: { tarball: 'https://registry.npmjs.org/x/-/x-3.0.0-rc.1.tgz' },
      },
    },
    time: {
      created: '2026-01-01T00:00:00.000Z',
      modified: '2026-05-21T00:00:00.000Z',
      '2.0.0': '2026-01-01T00:00:00.000Z',
      '3.0.0-rc.1': '2026-05-21T00:00:00.000Z',
    },
  };
}

async function publishPackage(
  packageName: string,
  token: string,
  keyword: string,
  access: 'public' | 'restricted',
): Promise<void> {
  const response = await exports.default.fetch(
    `http://localhost/${encodeURIComponent(packageName)}`,
    {
      method: 'PUT',
      body: JSON.stringify(publishDocument(packageName, '1.0.0', [keyword], access)),
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
    },
  );
  expect(response.status).toBe(200);
}

function publishDocument(
  packageName: string,
  version: string,
  keywords: Array<string>,
  access: 'public' | 'restricted' = 'public',
): PublishFixtureDocument {
  const attachmentName = `${packageName.split('/').at(-1)}-${version}.tgz`;
  const bytes = packageArchive(packageName, version);
  return {
    _id: packageName,
    name: packageName,
    access,
    description: 'package route fixture',
    'dist-tags': { latest: version },
    versions: {
      [version]: {
        name: packageName,
        version,
        description: 'package route fixture',
        keywords,
        license: 'MIT',
        dist: {
          tarball: `${testEnv.NPM_REGISTRY_PUBLIC_URL}/${encodeURIComponent(packageName)}/-/${attachmentName}`,
        },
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
 * Seeds a live OIDC install session linked to a workload and returns its token id.
 */
async function seedLiveOidcSession(workloadId: string): Promise<string> {
  const tokenId = `tok_${randomAlphanumeric(21)}`;
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  await testEnv.DB.batch([
    testEnv.DB.prepare(
      `INSERT INTO npm_tokens (id, name, token_prefix, token_hash, token_mask, kind, readonly, expires_at)
       VALUES (?, ?, ?, ?, ?, 'oidc_session', 1, ?)`,
    ).bind(tokenId, tokenId, `prefix-${tokenId}`, `hash-${tokenId}`, `mask-${tokenId}`, expiresAt),
    testEnv.DB.prepare(
      `INSERT INTO npm_oidc_sessions (token_id, kind, provider, provider_subject_hash, repository, expires_at)
       VALUES (?, 'install', 'github', ?, 'acme/widgets', ?)`,
    ).bind(tokenId, `subject-${tokenId}`, expiresAt),
    testEnv.DB.prepare(
      'INSERT INTO npm_oidc_session_workloads (token_id, workload_id) VALUES (?, ?)',
    ).bind(tokenId, workloadId),
  ]);
  return tokenId;
}

/**
 * Reads when a token was revoked, or null while it is live.
 */
async function tokenRevokedAt(tokenId: string): Promise<number | null> {
  const row = await testEnv.DB.prepare(
    'SELECT revoked_at AS revokedAt FROM npm_tokens WHERE id = ?',
  )
    .bind(tokenId)
    .first<{ revokedAt: number | null }>();
  return row?.revokedAt ?? null;
}

async function seedRegistryToken(
  name: string,
  options: {
    kind?: 'admin' | 'automation' | 'oidc_session';
    readonly?: 0 | 1;
    canRead?: 0 | 1;
    canPublish?: 0 | 1;
  } = {},
): Promise<string> {
  return (await seedRegistryTokenRecord(name, options)).secret;
}

async function seedRegistryTokenRecord(
  name: string,
  options: {
    kind?: 'admin' | 'automation' | 'oidc_session';
    readonly?: 0 | 1;
    canRead?: 0 | 1;
    canPublish?: 0 | 1;
    ownerRole?: 'admin' | 'member';
  } = {},
): Promise<SeededToken> {
  const id = crypto.randomUUID();
  const token = `fnt_${id.replaceAll('-', '')}`;
  const tokenId = `token-${id}`;
  const ownerUserId = await seedRegistryTokenOwner(testEnv, tokenId, options.ownerRole);
  await testEnv.DB.prepare(
    `
      INSERT INTO npm_tokens (
        id,
        name,
        token_prefix,
        token_hash,
        token_mask,
        owner_user_id,
        kind,
        readonly,
        can_read,
        can_publish
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
  )
    .bind(
      tokenId,
      name,
      tokenPrefixForSecret(token),
      await hashTokenSecret(token),
      maskTokenSecret(token),
      ownerUserId,
      options.kind ?? 'admin',
      options.readonly ?? 0,
      options.canRead ?? 1,
      options.canPublish ?? (options.readonly === 1 ? 0 : 1),
    )
    .run();

  return { id: tokenId, secret: token };
}

async function seedOrganization(slug: string): Promise<SeededOrganization> {
  const organization = {
    id: `org-${crypto.randomUUID()}`,
    slug,
    scope: `@${slug}`,
  };
  await testEnv.DB.prepare(
    `
      INSERT INTO npm_organizations (id, slug, scope, display_name)
      VALUES (?, ?, ?, ?)
    `,
  )
    .bind(organization.id, organization.slug, organization.scope, organization.slug)
    .run();

  return organization;
}

async function seedPackage(packageName: string, visibility: 'public' | 'private'): Promise<void> {
  await testEnv.DB.prepare(
    `
      INSERT INTO npm_packages (name, normalized_name, scope, visibility)
      VALUES (?, ?, ?, ?)
    `,
  )
    .bind(
      packageName,
      packageName.toLowerCase(),
      packageName.startsWith('@') ? packageName.split('/')[0] : null,
      visibility,
    )
    .run();
}

async function seedScope(
  tokenId: string,
  entity: 'package' | 'scope',
  action: 'read' | 'publish',
  target: string,
) {
  await testEnv.DB.prepare(
    'INSERT INTO npm_token_scopes (token_id, entity, action, target) VALUES (?, ?, ?, ?)',
  )
    .bind(tokenId, entity, action, target)
    .run();
}

async function getPackageVisibility(packageName: string): Promise<string | null> {
  const row = await testEnv.DB.prepare('SELECT visibility FROM npm_packages WHERE name = ?')
    .bind(packageName)
    .first<{ visibility: string }>();
  return row?.visibility ?? null;
}

/**
 * Sets the passthrough release-age policy.
 */
async function setMinReleaseAge(seconds: number): Promise<void> {
  await testEnv.DB.prepare(
    'UPDATE npm_passthrough_settings SET min_release_age_seconds = ? WHERE id = ?',
  )
    .bind(seconds, 'default')
    .run();
}

/**
 * A packument whose only version is old enough for any release-age policy used here.
 */
function agedPackument(packageName: string) {
  const tarballName = `${packageName}-1.0.0.tgz`;
  return {
    name: packageName,
    'dist-tags': { latest: '1.0.0' },
    versions: {
      '1.0.0': {
        name: packageName,
        version: '1.0.0',
        dist: {
          tarball: `https://registry.test/${encodeURIComponent(packageName)}/-/${tarballName}`,
        },
      },
    },
    time: { created: '2020-01-01T00:00:00.000Z', '1.0.0': '2020-01-01T00:00:00.000Z' },
  };
}

/**
 * Replaces the Worker cache with an in-memory one keyed by request URL, so the keys the registry
 * writes are the keys it later reads (no key is stubbed by the test).
 */
function installMemoryCache() {
  const entries = new Map<string, { body: string; headers: Headers }>();
  vi.stubGlobal('caches', {
    default: {
      match: async (request: Request) => {
        const entry = entries.get(request.url);
        return entry === undefined
          ? undefined
          : new Response(entry.body, { headers: entry.headers });
      },
      put: async (request: Request, response: Response) => {
        entries.set(request.url, {
          body: await response.text(),
          headers: new Headers(response.headers),
        });
      },
    },
  });
  return { keys: () => [...entries.keys()] };
}

async function npmjsCacheIdentity(): Promise<string> {
  const identity = await runRegistry(
    testEnv,
    upstreamCacheIdentity({ id: 'npmjs', url: 'https://registry.npmjs.org/' }),
  );
  if (identity === null) {
    throw new Error('the fixture needs an upstream cache identity');
  }

  return identity;
}

async function enablePassthrough(): Promise<void> {
  await resetPassthroughConfig();
  await testEnv.DB.prepare('UPDATE npm_passthrough_settings SET enabled = 1 WHERE id = ?')
    .bind('default')
    .run();
}

async function resetPassthroughConfig(): Promise<void> {
  await testEnv.DB.prepare(
    'UPDATE npm_passthrough_settings SET enabled = 0, min_release_age_seconds = 0 WHERE id = ?',
  )
    .bind('default')
    .run();
  await testEnv.DB.prepare('DELETE FROM npm_upstream_registries WHERE id <> ?').bind('npmjs').run();
  await testEnv.DB.prepare(
    `
      UPDATE npm_upstream_registries
      SET name = ?, url = ?, enabled = 1, sort_order = 100, request_timeout_ms = 10000, on_error = ?
      WHERE id = ?
    `,
  )
    .bind('npmjs', 'https://registry.npmjs.org/', 'stop', 'npmjs')
    .run();
}

/**
 * Upstream registry mock serving a tarball and a version manifest that declares the given
 * integrity.
 */
function upstreamTarballFetch(bytes: Uint8Array, integrity: string) {
  return vi.fn<(input: RequestInfo | URL) => Promise<Response>>(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return url.pathname.endsWith('.tgz')
      ? new Response(bytes, {
          status: 200,
          headers: { 'Content-Length': String(bytes.byteLength) },
        })
      : Response.json({ version: '1.0.0', dist: { integrity } });
  });
}

/**
 * SRI string for bytes.
 */
async function sha512Integrity(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-512', bytes));
  return `sha512-${btoa(String.fromCharCode(...digest))}`;
}

function fetchWithEnv(path: string, init: RequestInit, overrides: Partial<Env>): Promise<Response> {
  return fetchApi(
    {
      ...testEnv,
      ...overrides,
    },
    new Request(`http://localhost${path}`, init),
  );
}
