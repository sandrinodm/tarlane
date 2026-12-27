import { applyD1Migrations } from 'cloudflare:test';
import { Schema } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';

import type { Env } from '../env.ts';

import { RegistryErrorBody } from '../api/errors.ts';
import { packageArchive } from '../test/archive.ts';
import { testEnv } from '../test/env.ts';
import { fetchApi } from '../test/fetch-api.ts';
import { publishDocument, seedToken, withTarball } from '../test/npm-fixtures.ts';
import { ProfileResponse, TokenListResponse } from './accounts/contract.ts';
import { AttestationsResponse } from './attestations/contract.ts';
import { QuickAuditResponse } from './audit/contract.ts';
import { AllPackagesResponse, ChangesResponse } from './changes/contract.ts';
import {
  DownloadsBulkResponse,
  DownloadsPointResponse,
  DownloadsRangeResponse,
} from './downloads/contract.ts';
import { FileListResponse } from './files/contract.ts';
import { PingResponse } from './health/contract.ts';
import { Hook, HookListResponse } from './hooks/contract.ts';
import { RegistryKeysResponse } from './keys/contract.ts';
import { OidcExchangeSuccess, OidcInstallExchangeSuccess } from './oidc/contract.ts';
import {
  AbbreviatedPackument,
  DistTagsResponse,
  FullPackument,
  PackageVisibilityResponse,
  PublishDocument,
  PublishSuccess,
  VersionManifest,
} from './packages/contract.ts';
import { SearchResponse } from './search/contract.ts';
import {
  StageApprovedResponse,
  StageCreatedResponse,
  StagedListResponse,
  VersionStatusResponse,
} from './stage/contract.ts';
import { TrustedPublishersResponse } from './trust/contract.ts';
import { WhoamiResponse } from './whoami/contract.ts';

/**
 * The response schemas of the HTTP contract accept what the registry emits.
 *
 * Every fixture is a body the edge produced for a seeded registry, so a schema that drifts from the
 * real response fails here.
 */
const open: Env = { ...testEnv, REGISTRY_REQUIRE_AUTH: 'false' };

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

/**
 * Fetches JSON through the edge.
 */
async function json(
  path: string,
  token: string,
  init: RequestInit = {},
  accept?: string,
): Promise<{ status: number; body: unknown }> {
  const reqHeaders = new Headers(init.headers);
  reqHeaders.set('Authorization', `Bearer ${token}`);
  reqHeaders.set('Content-Type', 'application/json');
  if (accept !== undefined) {
    reqHeaders.set('Accept', accept);
  }

  const response = await fetchApi(
    open,
    new Request(`http://localhost${path}`, {
      ...init,
      headers: reqHeaders,
    }),
  );
  return { status: response.status, body: await response.json() };
}

/**
 * Decodes a fixture and fails with the schema's own explanation.
 */
const decode = <S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  value: unknown,
): S['Type'] => {
  try {
    return Schema.decodeUnknownSync(schema)(value);
  } catch (error) {
    const shown = value === undefined ? 'undefined' : JSON.stringify(value);
    throw new Error(`${String(error)} for ${shown.slice(0, 300)}`, { cause: error });
  }
};

describe('response contracts', () => {
  it('accepts the bodies the registry emits', async () => {
    const token = await seedToken('contract-admin');
    const name = `contract-pkg-${crypto.randomUUID()}`;
    const tarball = packageArchive(name, '1.0.0', { 'index.js': 'x' });
    const publishBody = withTarball(publishDocument(name, '1.0.0'), tarball);
    const path = `/${encodeURIComponent(name)}`;

    expect(() => decode(PublishDocument, publishBody)).not.toThrow();
    const published = await json(path, token, { method: 'PUT', body: JSON.stringify(publishBody) });
    expect(published.status).toBe(200);
    decode(PublishSuccess, published.body);

    expect(() => decode(PingResponse, { ok: true })).not.toThrow();
    decode(WhoamiResponse, (await json('/-/whoami', token)).body);

    const full = await json(path, token);
    const decoded = decode(FullPackument, full.body);
    expect(decoded.name).toBe(name);
    expect(
      decode(
        AbbreviatedPackument,
        (await json(path, token, {}, 'application/vnd.npm.install-v1+json')).body,
      ).name,
    ).toBe(name);
    decode(VersionManifest, (await json(`${path}/1.0.0`, token)).body);
    expect(
      decode(
        DistTagsResponse,
        (await json(`/-/package/${encodeURIComponent(name)}/dist-tags`, token)).body,
      ),
    ).toEqual({
      latest: '1.0.0',
    });
    decode(
      PackageVisibilityResponse,
      (await json(`/-/package/${encodeURIComponent(name)}/visibility`, token)).body,
    );
    decode(FileListResponse, (await json(`${path}/1.0.0/files`, token)).body);
    decode(SearchResponse, (await json(`/-/v1/search?text=${name}`, token)).body);
    decode(TokenListResponse, (await json('/-/npm/v1/tokens', token)).body);
    decode(ProfileResponse, (await json('/-/npm/v1/user', token)).body);
    decode(ChangesResponse, (await json('/_changes?since=0&limit=5', token)).body);
    decode(AllPackagesResponse, (await json('/-/all', token)).body);

    const hookBody = {
      type: 'package',
      name,
      endpoint: 'https://hooks.example.com/contract',
      secret: 's',
    };
    const created = await json('/-/npm/v1/hooks/hook', token, {
      method: 'POST',
      body: JSON.stringify(hookBody),
    });
    decode(Hook, created.body);
    decode(HookListResponse, (await json('/-/npm/v1/hooks', token)).body);

    const staged = await json(`/-/stage/package/${encodeURIComponent(name)}`, token, {
      method: 'POST',
      body: JSON.stringify(publishDocument(name, '1.1.0')),
    });
    expect(staged.status).toBe(201);
    const { stageId } = decode(StageCreatedResponse, staged.body);
    decode(
      StagedListResponse,
      (await json(`/-/stage?package=${encodeURIComponent(name)}`, token)).body,
    );
    decode(
      VersionStatusResponse,
      (await json(`/-/package/${encodeURIComponent(name)}/version/1.1.0/status`, token)).body,
    );
    const approver = await seedToken('contract-approver');
    const approved = await json(`/-/stage/${stageId}/approve`, approver, { method: 'POST' });
    decode(StageApprovedResponse, approved.body);

    decode(
      TrustedPublishersResponse,
      (await json(`/-/package/${encodeURIComponent(name)}/trust`, token)).body,
    );
  });

  it('accepts the error envelope every failure uses', async () => {
    const token = await seedToken('contract-errors');
    const failureCases = [
      ['/-/nope', 404],
      ['/pkg-that-does-not-exist-contract', 404],
    ] as const;
    const failures = await Promise.all(
      failureCases.map(async ([path, status]) => ({ status, failed: await json(path, token) })),
    );
    for (const { status, failed } of failures) {
      expect(failed.status).toBe(status);
      expect(() => decode(RegistryErrorBody, failed.body)).not.toThrow();
    }

    const unauthenticated = await fetchApi(
      { ...testEnv, REGISTRY_REQUIRE_AUTH: 'true' },
      new Request('http://localhost/-/whoami'),
    );
    decode(RegistryErrorBody, await unauthenticated.json());
    expect(() =>
      decode(RegistryErrorBody, {
        error: 'x',
        reason: 'x',
        type: 'x',
        statusCode: 400,
        code: 'E_X',
      }),
    ).not.toThrow();
    expect(() => decode(RegistryErrorBody, { error: 'x' })).toThrow(/./);
  });

  it('accepts the documented bodies that need external services to produce', () => {
    expect(() =>
      decode(AttestationsResponse, { attestations: [{ predicateType: 'x' }] }),
    ).not.toThrow();
    expect(() =>
      decode(DownloadsPointResponse, {
        downloads: 5,
        start: '2026-01-01',
        end: '2026-01-07',
        package: 'a',
      }),
    ).not.toThrow();
    expect(() =>
      decode(DownloadsRangeResponse, {
        start: '2026-01-01',
        end: '2026-01-07',
        package: 'a',
        downloads: [{ day: '2026-01-01', downloads: 2 }],
      }),
    ).not.toThrow();
    expect(() => decode(DownloadsBulkResponse, { a: null })).not.toThrow();
    expect(() =>
      decode(RegistryKeysResponse, {
        keys: [
          {
            expires: null,
            keyid: 'SHA256:abc',
            keytype: 'ecdsa-sha2-nistp256',
            scheme: 'ecdsa-sha2-nistp256',
            key: 'k',
          },
        ],
      }),
    ).not.toThrow();
    expect(() =>
      decode(QuickAuditResponse, {
        actions: [],
        advisories: {},
        muted: [],
        metadata: {
          vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 },
          dependencies: 0,
          devDependencies: 0,
          optionalDependencies: 0,
          totalDependencies: 0,
        },
        runId: 'r',
      }),
    ).not.toThrow();
    const stamp = '2026-01-01T00:00:00.000Z';
    expect(() =>
      decode(OidcExchangeSuccess, {
        token_type: 'oidc',
        token: 'npm_x',
        created: stamp,
        expires: stamp,
      }),
    ).not.toThrow();
    expect(() =>
      decode(OidcInstallExchangeSuccess, {
        token_type: 'oidc_install',
        token: 'npm_x',
        created: stamp,
        expires: stamp,
        registry: 'https://r/',
      }),
    ).not.toThrow();
  });
});
