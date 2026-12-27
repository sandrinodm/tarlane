import type { JsonObject } from '@tarlane/npm';

import { hashTokenSecret, maskTokenSecret, tokenPrefixForSecret } from '@tarlane/credentials';

import { packageArchive, fixtureArchive } from './archive.ts';
import { testEnv } from './env.ts';
import { fetchWithRegistryAuthDisabled, seedRegistryTokenOwner } from './registry-auth.ts';

/**
 * Description the fixtures give every package and version unless a test asks for another.
 */
const COMPAT_DESCRIPTION = 'compat fixture';

/**
 * Milliseconds in one second.
 */
const MILLIS_PER_SECOND = 1000;

/**
 * Lifetime of an OIDC session token seeded for a test.
 */
const OIDC_SESSION_TTL_SECONDS = 900;

/**
 * Options for the publish document fixture.
 */
export type PublishOptions = {
  /**
   * Dist-tag the version is published under; defaults to `latest`.
   */
  tag?: string;

  /**
   * Package and version description.
   */
  description?: string;

  /**
   * Name the attachment `@scope/pkg-1.0.0.tgz`, as npm does.
   */
  npmAttachmentName?: boolean;
};

/**
 * Tarball attachment entry inside a publish document fixture.
 */
export type PublishAttachmentFixture = {
  /**
   * MIME type of the attached tarball.
   */
  content_type: string;

  /**
   * Base64-encoded tarball bytes.
   */
  data: string;

  /**
   * Byte length of the decoded tarball.
   */
  length: number;
};

/**
 * Version manifest entry inside a publish document fixture.
 */
type PublishVersionFixture = {
  /**
   * Package name in the version manifest.
   */
  name: string;

  /**
   * Version string in the version manifest.
   */
  version: string;

  /**
   * Version description.
   */
  description: string;

  /**
   * Distribution metadata for the tarball.
   */
  dist: {
    /**
     * Tarball download URL.
     */
    tarball: string;

    /**
     * Optional SHA-1 shasum.
     */
    shasum?: string;

    /**
     * Optional SRI integrity string.
     */
    integrity?: string;
  };

  /**
   * Optional scripts map for install-script tests.
   */
  scripts?: Record<string, string>;

  /**
   * Optional dependencies map.
   */
  dependencies?: Record<string, string>;

  /**
   * Optional keywords array.
   */
  keywords?: Array<string>;

  /**
   * Optional deprecation notice.
   */
  deprecated?: string;

  /**
   * Optional README text.
   */
  readme?: string;
};

/**
 * Publish document payload returned by {@link publishDocument} and accepted by {@link withTarball}.
 */
export type PublishDocumentFixture = {
  /**
   * Document identifier matching the package name.
   */
  _id: string;

  /**
   * Package name.
   */
  name: string;

  /**
   * Package description.
   */
  description: string;

  /**
   * Dist-tag mapping.
   */
  'dist-tags': Record<string, string>;

  /**
   * Version manifests keyed by version string.
   */
  versions: Record<string, PublishVersionFixture>;

  /**
   * Tarball attachments keyed by attachment filename.
   */
  _attachments: Record<string, PublishAttachmentFixture>;

  /**
   * Optional package access level (`public` or `restricted`).
   */
  access?: string;

  /**
   * Optional search keywords.
   */
  keywords?: Array<string>;

  /**
   * Optional README text.
   */
  readme?: string;
};

/**
 * Payload accepted by {@link put}: a publish fixture or any JSON object.
 */
export type PutDocumentPayload = PublishDocumentFixture | JsonObject;

/**
 * Standard bearer authorization and JSON content-type headers returned by {@link headers}.
 */
export type JsonAuthHeaders = {
  /**
   * Bearer token authorization header.
   */
  Authorization: string;

  /**
   * JSON content-type header.
   */
  'Content-Type': string;
};

/**
 * Builds an npm publish document the way libnpmpublish does.
 */
export function publishDocument(
  packageName: string,
  version: string,
  options: PublishOptions = {},
): PublishDocumentFixture {
  const unscoped = packageName.split('/').at(-1) ?? packageName;
  const attachmentName = options.npmAttachmentName
    ? `${packageName}-${version}.tgz`
    : `${unscoped}-${version}.tgz`;
  const bytes = packageArchive(packageName, version);
  return {
    _id: packageName,
    name: packageName,
    description: options.description ?? COMPAT_DESCRIPTION,
    'dist-tags': { [options.tag ?? 'latest']: version },
    versions: {
      [version]: {
        name: packageName,
        version,
        description: options.description ?? COMPAT_DESCRIPTION,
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
 * PUTs a publish document.
 */
export function put(
  token: string,
  packageName: string,
  document: PutDocumentPayload,
): Promise<Response> {
  return fetchWithRegistryAuthDisabled(testEnv, `/${encodeURIComponent(packageName)}`, {
    method: 'PUT',
    headers: headers(token),
    body: JSON.stringify(document),
  });
}

/**
 * Sends an authenticated GET.
 */
export function get(
  token: string,
  path: string,
  extra: Record<string, string> = {},
): Promise<Response> {
  return fetchWithRegistryAuthDisabled(testEnv, path, { headers: { ...headers(token), ...extra } });
}

/**
 * Bearer and JSON headers.
 */
export function headers(token: string): JsonAuthHeaders {
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

/**
 * Token ids by secret, for adding scopes after creation.
 */
const tokenIds = new Map<string, string>();

/**
 * Seeds a registry token and returns its secret.
 */
export async function seedToken(
  name: string,
  options: {
    kind?: 'admin' | 'automation' | 'oidc_session';
    ownerRole?: 'admin' | 'member';
    scopes?: Array<[string, string]>;
  } = {},
): Promise<string> {
  const id = crypto.randomUUID();
  const secret = `fnt_${id.replaceAll('-', '')}`;
  const tokenId = `token-${id}`;
  const kind = options.kind ?? 'admin';
  const ownerUserId =
    kind === 'oidc_session'
      ? null
      : await seedRegistryTokenOwner(testEnv, tokenId, options.ownerRole);
  await testEnv.DB.prepare(
    `
      INSERT INTO npm_tokens (id, name, token_prefix, token_hash, token_mask, owner_user_id, kind, can_publish, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
    `,
  )
    .bind(
      tokenId,
      name,
      tokenPrefixForSecret(secret),
      await hashTokenSecret(secret),
      maskTokenSecret(secret),
      ownerUserId,
      kind,
      kind === 'oidc_session'
        ? Math.floor(Date.now() / MILLIS_PER_SECOND) + OIDC_SESSION_TTL_SECONDS
        : null,
    )
    .run();
  tokenIds.set(secret, tokenId);
  await seedScopes(secret, options.scopes ?? []);
  return secret;
}

/**
 * Grants package scopes to a seeded token.
 */
export async function seedScopes(secret: string, scopes: Array<[string, string]>): Promise<void> {
  await Promise.all(
    scopes.map(([action, target]) =>
      testEnv.DB.prepare(
        "INSERT INTO npm_token_scopes (token_id, entity, action, target) VALUES (?, 'package', ?, ?)",
      )
        .bind(tokenIds.get(secret), action, target)
        .run(),
    ),
  );
}

/**
 * Seeds an active organization owning a scope.
 */
export async function seedOrganization(scope: string): Promise<void> {
  const slug = scope.slice(1);
  await testEnv.DB.prepare(
    'INSERT INTO npm_organizations (id, slug, scope, display_name) VALUES (?, ?, ?, ?)',
  )
    .bind(`org-${slug}`, slug, scope, slug)
    .run();
}

/**
 * Grants the owner of a seeded token publish access to a package or to an organization scope such
 * as `@acme`.
 */
export async function seedPublishGrant(
  secret: string,
  target: { packageName: string } | { organizationScope: string },
  options: { role?: 'maintainer' | 'owner' } = {},
): Promise<void> {
  const userId = `user-${tokenIds.get(secret)}`;
  const organizationId =
    'organizationScope' in target ? `org-${target.organizationScope.slice(1)}` : null;
  await testEnv.DB.prepare(
    'INSERT INTO npm_publish_grants (id, user_id, package_name, organization_id, role) VALUES (?, ?, ?, ?, ?)',
  )
    .bind(
      crypto.randomUUID(),
      userId,
      'packageName' in target ? target.packageName : null,
      organizationId,
      options.role ?? 'maintainer',
    )
    .run();
}

/**
 * Removes every publish grant held by the owner of a seeded token.
 */
export async function removePublishGrants(secret: string): Promise<void> {
  await testEnv.DB.prepare('DELETE FROM npm_publish_grants WHERE user_id = ?')
    .bind(`user-${tokenIds.get(secret)}`)
    .run();
}

/**
 * Builds a compressed archive for fixtures that customize individual files.
 */
export function buildTarball(files: Record<string, string>): Promise<Uint8Array> {
  return Promise.resolve(fixtureArchive(files));
}

/**
 * Replaces the tarball attachment of a publish document.
 */
export function withTarball<T extends { _attachments: Record<string, PublishAttachmentFixture> }>(
  document: T,
  bytes: Uint8Array,
): T {
  const [name] = Object.keys(document._attachments);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return {
    ...document,
    _attachments: {
      [name ?? 'package.tgz']: {
        content_type: 'application/octet-stream',
        data: btoa(binary),
        length: bytes.byteLength,
      },
    },
  };
}
