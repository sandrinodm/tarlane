import { attachments, auditLogs, packages, packageVersions, publishAttempts } from '@tarlane/db';
import { Database, DatabaseError } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { makeObjectStorage, ObjectStorage, StorageError } from '@tarlane/storage';
import { applyD1Migrations } from 'cloudflare:test';
import { Cause, Effect, Exit, Logger } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';

import type { Env } from '../../env.ts';
import type { JsonRecord } from '../../runtime/json.ts';
import type { PublishDocument } from './types.ts';

import { isJsonRecord, parseJsonRecord } from '../../runtime/json.ts';
import { packageArchive } from '../../test/archive.ts';
import { createDb } from '../../test/db.ts';
import { testEnv } from '../../test/env.ts';
import { fetchWithRegistryAuthDisabled } from '../../test/registry-auth.ts';
import { runRegistry } from '../../test/run.ts';
import { runNpmCleanup } from '../cleanup/index.ts';
import { getPackageMetadata, getTarballMetadata } from '../metadata/index.ts';
import { truncateUtf8 } from './fields.ts';
import {
  activatePublish,
  finalTarballKey,
  PUBLIC_PACKAGE_ADMIN_ONLY,
  stageTarballKey,
  validatePublishDocument,
} from './index.ts';

type ValidateFailure = {
  ok: false;
  status: number;
  error: string;
  reason: string;
  code?: string;
};

type ActivateFailure = {
  ok: false;
  status: number;
  error: string;
  reason: string;
  code: string;
  attemptId?: string;
};

type PublishSpecAttachment = {
  content_type: string;
  data?: string;
  length: number;
};

type PublishSpecVersion = {
  name: string;
  version: string;
  description?: string;
  homepage?: string;
  peerDependencies?: { [dep: string]: string };
  peerDependenciesMeta?: { [dep: string]: { optional: boolean } };
  bundledDependencies?: Array<string>;
  libc?: Array<string>;
  funding?: string;
  scripts?: { [name: string]: string };
  readme?: string;
  dist: {
    tarball?: string;
    shasum?: string;
    integrity?: string;
  };
};

type PublishSpecDocument = {
  _id: string;
  name: string;
  description: string;
  access?: string;
  'dist-tags'?: { [tag: string]: string };
  versions: { [version: string]: PublishSpecVersion };
  _attachments: { [filename: string]: PublishSpecAttachment };
  readme?: string;
  readmeFilename?: string;
};

/**
 * Validates a publish document and reports the outcome as data for concise assertions.
 */
function validateOutcome(input: Parameters<typeof validatePublishDocument>[0]) {
  return runRegistry(
    testEnv,
    validatePublishDocument(input).pipe(
      Effect.map((value) => ({ ok: true as const, value })),
      Effect.catchTag('RegistryError', (error) => {
        const failure: ValidateFailure = {
          ok: false,
          status: error.status,
          error: error.error,
          reason: error.reason,
        };
        if (error.code !== undefined) {
          failure.code = error.code;
        }

        return Effect.succeed(failure);
      }),
    ),
  );
}

/**
 * Activates a publish and reports the outcome as data for concise assertions.
 */
function activateOutcome(
  runEnv: Env,
  input: Parameters<typeof activatePublish>[0],
  wrapDatabase: (database: Database['Service']) => Database['Service'] = (database) => database,
) {
  return runRegistry(
    runEnv,
    Database.use((database) =>
      activatePublish(input).pipe(Effect.provideService(Database, wrapDatabase(database))),
    ).pipe(
      Effect.map((activated) => ({ ok: true as const, ...activated })),
      Effect.catchTag('PublishActivationError', (error) => {
        const failure: ActivateFailure = {
          ok: false,
          status: error.status,
          error: error.error,
          reason: error.reason,
          code: error.code,
        };
        if (error.attemptId !== undefined) {
          failure.attemptId = error.attemptId;
        }

        return Effect.succeed(failure);
      }),
    ),
  );
}

/**
 * Reads an expected attachment entry from a fixture publish document.
 */
function attachmentEntry(document: PublishSpecDocument, filename: string): PublishSpecAttachment {
  const entry = document._attachments[filename];
  if (entry === undefined) {
    throw new Error(`Missing fixture attachment: ${filename}`);
  }

  return entry;
}

/**
 * Reads an expected version manifest entry from a fixture publish document.
 */
function versionEntry(document: PublishSpecDocument, version: string): PublishSpecVersion {
  const entry = document.versions[version];
  if (entry === undefined) {
    throw new Error(`Missing fixture version: ${version}`);
  }

  return entry;
}

/**
 * Validates a publish whose archive has the given number of files.
 */
function validateEntries(count: number) {
  const tarball = packageArchive(
    'entry-limit',
    '1.0.0',
    Object.fromEntries(Array.from({ length: count - 1 }, (_, index) => [`f${index}.js`, ''])),
  );
  const document = publishDocument('entry-limit', '1.0.0');
  const attachment = attachmentEntry(document, 'entry-limit-1.0.0.tgz');
  attachment.data = bytesToBase64(tarball);
  attachment.length = tarball.byteLength;
  return validateOutcome({
    routePackageName: 'entry-limit',
    document,
    maxPublishBytes: 16 * 1024 * 1024,
    maxReadmeBytes: 1024,
  });
}

const tarballBytes = packageArchive('pkg-a', '1.0.0');
const tarballData = bytesToBase64(tarballBytes);
const sigstoreBytes = new TextEncoder().encode(
  '{"mediaType":"application/vnd.dev.sigstore.bundle+json"}',
);
const sigstoreData = bytesToBase64(sigstoreBytes);

/**
 * Sigstore bundle media type sent by npm 10.9 and later (libnpmpublish).
 */
const SIGSTORE_V03 = 'application/vnd.dev.sigstore.bundle.v0.3+json';

/**
 * Legacy Sigstore bundle media type with a version parameter.
 */
const SIGSTORE_V02 = 'application/vnd.dev.sigstore.bundle+json;version=0.2';

/**
 * Builds the `_attachments` entry libnpmpublish sends: raw JSON text with the bundle media type as
 * content type and the string length as `length`.
 */
function clientProvenanceAttachment(bundle: Uint8Array, contentType = SIGSTORE_V03) {
  const text = new TextDecoder().decode(bundle);
  return { content_type: contentType, data: text, length: text.length };
}

/**
 * Builds a Sigstore bundle whose in-toto subject names the fixture tarball.
 */
async function provenanceBundle(
  packageName: string,
  version: string,
  bytes: Uint8Array = packageArchive(packageName, version),
  mediaType = SIGSTORE_V03,
): Promise<Uint8Array> {
  const sha512 = [...new Uint8Array(await crypto.subtle.digest('SHA-512', bytes))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  const statement = {
    _type: 'https://in-toto.io/Statement/v1',
    subject: [
      {
        name: `pkg:npm/${encodeURIComponent(packageName).replace('%2F', '/')}@${version}`,
        digest: { sha512 },
      },
    ],
    predicateType: 'https://slsa.dev/provenance/v1',
    predicate: { note: 'caf\u00e9' },
  };
  return new TextEncoder().encode(
    JSON.stringify({
      mediaType,
      verificationMaterial: {
        certificate: { rawBytes: 'Y2VydA==' },
        tlogEntries: [
          {
            logIndex: '1',
            logId: { keyId: 'a2V5' },
            kindVersion: { kind: 'dsse', version: '0.0.1' },
          },
        ],
      },
      dsseEnvelope: {
        payload: bytesToBase64(new TextEncoder().encode(JSON.stringify(statement))),
        payloadType: 'application/vnd.in-toto+json',
        signatures: [{ sig: 'c2ln', keyid: '' }],
      },
    }),
  );
}
beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

describe('publish document validation', () => {
  it('rejects small compressed archives whose unpacked contents exceed the publish budget', async () => {
    const compressed = new Uint8Array(
      await new Response(
        new Blob([new Uint8Array(4096)]).stream().pipeThrough(new CompressionStream('gzip')),
      ).arrayBuffer(),
    );
    const document = publishDocument('expansion-test', '1.0.0');
    const attachment = attachmentEntry(document, 'expansion-test-1.0.0.tgz');
    attachment.data = bytesToBase64(compressed);
    attachment.length = compressed.byteLength;
    expect(compressed.byteLength).toBeLessThan(128);
    expect(
      await validateOutcome({
        routePackageName: 'expansion-test',
        document,
        maxPublishBytes: 128,
        maxReadmeBytes: 1024,
      }),
    ).toMatchObject({
      ok: false,
      status: 413,
      error: 'payload_too_large',
      reason: 'unpacked tarball exceeds maximum size of 128 bytes',
      code: 'E_PAYLOAD_TOO_LARGE',
    });
  });

  it('names the entry limit when an archive has too many files', async () => {
    await expect(validateEntries(10_000)).resolves.toMatchObject({ ok: true });
    await expect(validateEntries(10_001)).resolves.toEqual({
      ok: false,
      status: 400,
      error: 'publish_invalid',
      reason: 'package tarball has more than 10000 entries',
      code: 'E_ATTACHMENT_INVALID',
    });
  });

  it('accepts a valid single-version npm publish document', async () => {
    const result = await validateOutcome({
      routePackageName: 'pkg-a',
      document: publishDocument('pkg-a', '1.0.0'),
      maxPublishBytes: 4096,
      maxReadmeBytes: 1024,
    });
    expect(result.ok).toBe(true);
    expect(result.ok && result.value.packageName).toBe('pkg-a');
    expect(result.ok && result.value.version).toBe('1.0.0');
    expect(result.ok && result.value.tarball.length).toBe(tarballBytes.byteLength);
  });

  it('keeps install-relevant fields in the abbreviated manifest', async () => {
    const document = publishDocument('pkg-abbrev', '1.0.0');
    Object.assign(versionEntry(document, '1.0.0'), {
      peerDependencies: { react: '*' },
      peerDependenciesMeta: { react: { optional: true } },
      bundledDependencies: ['inner'],
      libc: ['glibc'],
      funding: 'https://example.test/fund',
      scripts: { postinstall: 'node setup.js', test: 'vitest' },
      readme: 'not install metadata',
    });

    const result = await validateOutcome({
      routePackageName: 'pkg-abbrev',
      document,
      maxPublishBytes: 4096,
      maxReadmeBytes: 1024,
    });
    expect(result.ok && result.value.abbreviatedManifest).toMatchObject({
      peerDependenciesMeta: { react: { optional: true } },
      bundleDependencies: ['inner'],
      libc: ['glibc'],
      funding: 'https://example.test/fund',
      hasInstallScript: true,
    });
    expect(result.ok && result.value.abbreviatedManifest).not.toHaveProperty('scripts');
    expect(result.ok && result.value.abbreviatedManifest).not.toHaveProperty('readme');
  });

  it('extracts README content from npm tarballs when the publish document omits readme', async () => {
    const document = publishDocument('pkg-a', '1.0.0');
    const tarball = await npmStyleTarball({
      'package/package.json': JSON.stringify({ name: 'pkg-a', version: '1.0.0' }),
      'package/README.md': '# Tarball README\n\nPublished by npm.',
    });
    delete document.readme;
    delete document.readmeFilename;
    const attachment = attachmentEntry(document, 'pkg-a-1.0.0.tgz');
    attachment.data = bytesToBase64(tarball);
    attachment.length = tarball.byteLength;

    const result = await validateOutcome({
      routePackageName: 'pkg-a',
      document,
      maxPublishBytes: 4096,
      maxReadmeBytes: 1024,
    });
    expect(result.ok).toBe(true);
    expect(result.ok && result.value.packageMetadata.readme).toBe(
      '# Tarball README\n\nPublished by npm.',
    );
    expect(result.ok && result.value.packageMetadata.readmeFilename).toBe('README.md');
  });

  it('rejects route and document package name mismatches', async () => {
    const result = await validateOutcome({
      routePackageName: 'pkg-a',
      document: publishDocument('pkg-b', '1.0.0'),
      maxPublishBytes: 4096,
      maxReadmeBytes: 1024,
    });
    expect(result).toMatchObject({
      ok: false,
      status: 400,
      code: 'E_PACKAGE_NAME_MISMATCH',
    });
  });

  it('rejects documents with zero or multiple versions', async () => {
    const noVersions = publishDocument('pkg-a', '1.0.0');
    noVersions.versions = {};

    const multipleVersions = publishDocument('pkg-a', '1.0.0');
    multipleVersions.versions['2.0.0'] = { name: 'pkg-a', version: '2.0.0', dist: {} };

    await expect(validateForPkgA(noVersions)).resolves.toMatchObject({
      ok: false,
      code: 'E_PUBLISH_INVALID',
    });
    await expect(validateForPkgA(multipleVersions)).resolves.toMatchObject({
      ok: false,
      code: 'E_PUBLISH_INVALID',
    });
  });

  it('rejects invalid semver', async () => {
    await expect(validateForPkgA(publishDocument('pkg-a', 'not-semver'))).resolves.toMatchObject({
      ok: false,
      code: 'E_VERSION_INVALID',
    });
    await expect(validateForPkgA(publishDocument('pkg-a', '1.0.0-01'))).resolves.toMatchObject({
      ok: false,
      code: 'E_VERSION_INVALID',
    });
    await expect(
      validateForPkgA(publishDocument('pkg-a', '1.0.0-alpha..1')),
    ).resolves.toMatchObject({
      ok: false,
      code: 'E_VERSION_INVALID',
    });
    await expect(validateForPkgA(publishDocument('pkg-a', '1.0.0+'))).resolves.toMatchObject({
      ok: false,
      code: 'E_VERSION_INVALID',
    });
  });

  it('rejects missing, unsupported, invalid, or length-mismatched attachments', async () => {
    const missing = publishDocument('pkg-a', '1.0.0');
    missing._attachments = {};

    const unsupported = publishDocument('pkg-a', '1.0.0');
    unsupported._attachments['pkg-a-1.0.0.sig'] = {
      content_type: 'application/octet-stream',
      data: tarballData,
      length: tarballBytes.byteLength,
    };

    const invalidBase64 = publishDocument('pkg-a', '1.0.0');
    attachmentEntry(invalidBase64, 'pkg-a-1.0.0.tgz').data = 'not base64!!';

    const badLength = publishDocument('pkg-a', '1.0.0');
    attachmentEntry(badLength, 'pkg-a-1.0.0.tgz').length = 999;

    await expect(validateForPkgA(missing)).resolves.toMatchObject({
      ok: false,
      code: 'E_ATTACHMENT_MISSING',
    });
    await expect(validateForPkgA(unsupported)).resolves.toMatchObject({
      ok: false,
      code: 'E_UNSUPPORTED_ATTACHMENT',
    });
    await expect(validateForPkgA(invalidBase64)).resolves.toMatchObject({
      ok: false,
      code: 'E_ATTACHMENT_INVALID',
    });
    await expect(validateForPkgA(badLength)).resolves.toMatchObject({
      ok: false,
      code: 'E_ATTACHMENT_INVALID',
    });
  });

  it('rejects a tarball attachment named for another version', async () => {
    const document = publishDocument('pkg-a', '1.0.1');
    const attachment = attachmentEntry(document, 'pkg-a-1.0.1.tgz');
    document._attachments = { 'pkg-a-1.0.0.tgz': attachment };
    versionEntry(document, '1.0.1').dist.tarball =
      'https://registry.example/pkg-a/-/pkg-a-1.0.0.tgz';

    await expect(validateForPkgA(document)).resolves.toMatchObject({
      ok: false,
      code: 'E_ATTACHMENT_INVALID',
    });

    const otherPackage = publishDocument('pkg-a', '1.0.1');
    otherPackage._attachments = {
      'other-1.0.1.tgz': attachmentEntry(otherPackage, 'pkg-a-1.0.1.tgz'),
    };
    versionEntry(otherPackage, '1.0.1').dist.tarball =
      'https://registry.example/pkg-a/-/other-1.0.1.tgz';
    await expect(validateForPkgA(otherPackage)).resolves.toMatchObject({
      ok: false,
      code: 'E_ATTACHMENT_INVALID',
    });
  });

  it('accepts a libnpmpublish-shaped v0.3 sigstore sidecar as raw JSON text', async () => {
    const document = publishDocument('pkg-a', '1.0.0');
    const bundle = await provenanceBundle('pkg-a', '1.0.0');
    document._attachments['pkg-a-1.0.0.sigstore'] = clientProvenanceAttachment(bundle);
    const result = await validateOutcome({
      routePackageName: 'pkg-a',
      document,
      maxPublishBytes: 4096,
      maxReadmeBytes: 1024,
    });
    expect(result.ok).toBe(true);
    expect(result.ok && result.value.tarball.length).toBe(tarballBytes.byteLength);
    expect(result.ok && result.value.provenanceAttachments).toEqual([
      {
        attachmentName: 'pkg-a-1.0.0.sigstore',
        contentType: SIGSTORE_V03,
        bytes: bundle,
        length: bundle.byteLength,
      },
    ]);
  });

  it('accepts a v0.2 versioned content type with raw JSON text', async () => {
    const document = publishDocument('pkg-a', '1.0.0');
    const bundle = await provenanceBundle('pkg-a', '1.0.0', tarballBytes, SIGSTORE_V02);
    document._attachments['pkg-a-1.0.0.sigstore'] = clientProvenanceAttachment(
      bundle,
      SIGSTORE_V02,
    );
    const result = await validateOutcome({
      routePackageName: 'pkg-a',
      document,
      maxPublishBytes: 4096,
      maxReadmeBytes: 1024,
    });
    expect(result.ok).toBe(true);
  });

  it('accepts a legacy base64 sigstore sidecar', async () => {
    const document = publishDocument('pkg-a', '1.0.0');
    const bundle = await provenanceBundle('pkg-a', '1.0.0', tarballBytes, SIGSTORE_V02);
    document._attachments['pkg-a-1.0.0.sigstore'] = {
      content_type: SIGSTORE_V02,
      data: bytesToBase64(bundle),
      length: bundle.byteLength,
    };
    const result = await validateOutcome({
      routePackageName: 'pkg-a',
      document,
      maxPublishBytes: 4096,
      maxReadmeBytes: 1024,
    });
    expect(result.ok && result.value.provenanceAttachments[0]?.bytes).toEqual(bundle);
  });

  it('accepts either character or byte length for non-ASCII JSON bundles', async () => {
    const base = parseJsonRecord(
      new TextDecoder().decode(await provenanceBundle('pkg-a', '1.0.0')),
    );
    const text = JSON.stringify({ ...base, note: 'caf\u00e9' });
    const bundle = new TextEncoder().encode(text);
    expect(bundle.byteLength).toBeGreaterThan(text.length);
    const results = await Promise.all(
      [text.length, bundle.byteLength].map((length) => {
        const document = publishDocument('pkg-a', '1.0.0');
        document._attachments['pkg-a-1.0.0.sigstore'] = {
          content_type: SIGSTORE_V03,
          data: text,
          length,
        };
        return validateOutcome({
          routePackageName: 'pkg-a',
          document,
          maxPublishBytes: 4096,
          maxReadmeBytes: 1024,
        });
      }),
    );
    for (const result of results) {
      expect(result.ok).toBe(true);
    }
  });

  it('rejects sigstore JSON that is not an object, has a wrong length, or a mismatched media type', async () => {
    const bundle = await provenanceBundle('pkg-a', '1.0.0');

    const notObject = publishDocument('pkg-a', '1.0.0');
    notObject._attachments['pkg-a-1.0.0.sigstore'] = {
      content_type: SIGSTORE_V03,
      data: bytesToBase64(new TextEncoder().encode('[1,2]')),
      length: 5,
    };

    const truncated = publishDocument('pkg-a', '1.0.0');
    truncated._attachments['pkg-a-1.0.0.sigstore'] = {
      content_type: SIGSTORE_V03,
      data: '{"a":',
      length: 5,
    };

    const badLength = publishDocument('pkg-a', '1.0.0');
    badLength._attachments['pkg-a-1.0.0.sigstore'] = {
      ...clientProvenanceAttachment(bundle),
      length: 7,
    };

    const mismatched = publishDocument('pkg-a', '1.0.0');
    mismatched._attachments['pkg-a-1.0.0.sigstore'] = clientProvenanceAttachment(
      bundle,
      SIGSTORE_V02,
    );

    const results = await Promise.all(
      [notObject, truncated, badLength, mismatched].map((document) => validateForPkgA(document)),
    );
    for (const result of results) {
      expect(result).toMatchObject({ ok: false, code: 'E_ATTACHMENT_INVALID' });
    }
  });

  it('rejects provenance bundles that describe another tarball or version', async () => {
    const bundles = [
      new TextEncoder().encode(JSON.stringify({ mediaType: SIGSTORE_V03 })),
      await provenanceBundle('pkg-a', '2.0.0'),
      await provenanceBundle('pkg-b', '1.0.0'),
      await provenanceBundle('pkg-a', '1.0.0', new TextEncoder().encode('other tarball')),
    ];
    const results = await Promise.all(
      bundles.map((bundle) => {
        const document = publishDocument('pkg-a', '1.0.0');
        document._attachments['pkg-a-1.0.0.sigstore'] = clientProvenanceAttachment(bundle);
        return validateForPkgA(document);
      }),
    );
    for (const result of results) {
      expect(result).toMatchObject({ ok: false, code: 'E_ATTACHMENT_INVALID' });
    }
  });

  it('rejects invalid sigstore sidecars', async () => {
    const invalidContentType = publishDocument('pkg-a', '1.0.0');
    invalidContentType._attachments['pkg-a-1.0.0.sigstore'] = {
      content_type: 'application/octet-stream',
      data: sigstoreData,
      length: sigstoreBytes.byteLength,
    };

    const badSuffixContentType = publishDocument('pkg-a', '1.0.0');
    badSuffixContentType._attachments['pkg-a-1.0.0.sigstore'] = {
      content_type: 'application/vnd.dev.sigstore.bundle+json-bad',
      data: sigstoreData,
      length: sigstoreBytes.byteLength,
    };

    const missingData = publishDocument('pkg-a', '1.0.0');
    missingData._attachments['pkg-a-1.0.0.sigstore'] = {
      content_type: 'application/vnd.dev.sigstore.bundle+json;version=0.2',
      length: sigstoreBytes.byteLength,
    };

    const invalidData = publishDocument('pkg-a', '1.0.0');
    invalidData._attachments['pkg-a-1.0.0.sigstore'] = {
      content_type: 'application/vnd.dev.sigstore.bundle+json;version=0.2',
      data: 'not base64!!',
      length: sigstoreBytes.byteLength,
    };

    const badLength = publishDocument('pkg-a', '1.0.0');
    badLength._attachments['pkg-a-1.0.0.sigstore'] = {
      content_type: 'application/vnd.dev.sigstore.bundle+json;version=0.2',
      data: sigstoreData,
      length: 999,
    };

    await expect(validateForPkgA(invalidContentType)).resolves.toMatchObject({
      ok: false,
      code: 'E_ATTACHMENT_INVALID',
    });
    await expect(validateForPkgA(badSuffixContentType)).resolves.toMatchObject({
      ok: false,
      code: 'E_ATTACHMENT_INVALID',
    });
    await expect(validateForPkgA(missingData)).resolves.toMatchObject({
      ok: false,
      code: 'E_ATTACHMENT_INVALID',
    });
    await expect(validateForPkgA(invalidData)).resolves.toMatchObject({
      ok: false,
      code: 'E_ATTACHMENT_INVALID',
    });
    await expect(validateForPkgA(badLength)).resolves.toMatchObject({
      ok: false,
      code: 'E_ATTACHMENT_INVALID',
    });
  });

  it('rejects oversized tarballs and truncates oversized readmes', async () => {
    const oversizedTarball = await validateOutcome({
      routePackageName: 'pkg-a',
      document: publishDocument('pkg-a', '1.0.0'),
      maxPublishBytes: 4,
      maxReadmeBytes: 1024,
    });

    const oversizedReadme = await validateOutcome({
      routePackageName: 'pkg-a',
      document: { ...publishDocument('pkg-a', '1.0.0'), readme: 'x'.repeat(20) },
      maxPublishBytes: 4096,
      maxReadmeBytes: 4,
    });

    expect(oversizedTarball).toMatchObject({ ok: false, status: 413, code: 'E_PAYLOAD_TOO_LARGE' });
    expect(oversizedReadme.ok && oversizedReadme.value.packageMetadata.readme).toBe('xxxx');
  });

  it('rejects digest and integrity mismatches', async () => {
    const badSha1 = publishDocument('pkg-a', '1.0.0');
    versionEntry(badSha1, '1.0.0').dist.shasum = 'bad';

    const badIntegrity = publishDocument('pkg-a', '1.0.0');
    versionEntry(badIntegrity, '1.0.0').dist.integrity = 'sha512-bad';

    await expect(validateForPkgA(badSha1)).resolves.toMatchObject({
      ok: false,
      code: 'E_DIGEST_MISMATCH',
    });
    await expect(validateForPkgA(badIntegrity)).resolves.toMatchObject({
      ok: false,
      code: 'E_DIGEST_MISMATCH',
    });
  });

  it('defaults dist-tags to latest when absent and rejects tags pointing at other versions', async () => {
    const omitted = publishDocument('pkg-a', '1.0.0');
    delete omitted['dist-tags'];

    const valid = await validateOutcome({
      routePackageName: 'pkg-a',
      document: omitted,
      maxPublishBytes: 4096,
      maxReadmeBytes: 1024,
    });

    const badTag = publishDocument('pkg-a', '1.0.0');
    badTag['dist-tags'] = { latest: '2.0.0' };

    expect(valid.ok && valid.value.distTags).toEqual({ latest: '1.0.0' });
    await expect(validateForPkgA(badTag)).resolves.toMatchObject({
      ok: false,
      code: 'E_PUBLISH_INVALID',
    });
  });

  it('defaults unscoped publishes to public visibility', async () => {
    const result = await validateOutcome({
      routePackageName: 'pkg-a',
      document: publishDocument('pkg-a', '1.0.0'),
      maxPublishBytes: 4096,
      maxReadmeBytes: 1024,
    });
    expect(result.ok && result.value.visibility).toBe('public');
  });

  it('defaults scoped publishes to private visibility', async () => {
    const result = await validateOutcome({
      routePackageName: '@scope/pkg-a',
      document: publishDocument('@scope/pkg-a', '1.0.0'),
      maxPublishBytes: 4096,
      maxReadmeBytes: 1024,
    });
    expect(result.ok && result.value.visibility).toBe('private');
  });

  it('resolves npm access values to package visibility', async () => {
    const publicDocument = publishDocument('@scope/pkg-a', '1.0.0');
    publicDocument.access = 'public';

    const restrictedDocument = publishDocument('pkg-a', '1.0.0');
    restrictedDocument.access = 'restricted';

    const publicResult = await validateOutcome({
      routePackageName: '@scope/pkg-a',
      document: publicDocument,
      maxPublishBytes: 4096,
      maxReadmeBytes: 1024,
    });
    const restrictedResult = await validateOutcome({
      routePackageName: 'pkg-a',
      document: restrictedDocument,
      maxPublishBytes: 4096,
      maxReadmeBytes: 1024,
    });

    expect(publicResult.ok && publicResult.value.visibility).toBe('public');
    expect(restrictedResult.ok && restrictedResult.value.visibility).toBe('private');
  });

  it('rejects invalid npm access values', async () => {
    const document = publishDocument('pkg-a', '1.0.0');
    document.access = 'internal';
    const result = await validateOutcome({
      routePackageName: 'pkg-a',
      document,
      maxPublishBytes: 4096,
      maxReadmeBytes: 1024,
    });
    expect(result).toMatchObject({
      ok: false,
      status: 400,
      code: 'E_PUBLISH_INVALID',
    });
  });

  it('rejects private as a publish access value', async () => {
    const document = publishDocument('pkg-a', '1.0.0');
    document.access = 'private';
    const result = await validateOutcome({
      routePackageName: 'pkg-a',
      document,
      maxPublishBytes: 4096,
      maxReadmeBytes: 1024,
    });
    expect(result).toMatchObject({
      ok: false,
      status: 400,
      code: 'E_PUBLISH_INVALID',
    });
  });
});

describe('publish activation', () => {
  it('builds stable tarball keys and opaque metadata revisions', async () => {
    const publish = await expectValidatedPublish(`pkg-${crypto.randomUUID()}`, '1.0.0');
    const attemptId = `attempt-${crypto.randomUUID()}`;
    expect(stageTarballKey(publish, attemptId)).toBe(
      `_staging/${attemptId}/${encodeURIComponent(publish.packageName)}/1.0.0/${encodeURIComponent(
        publish.tarball.attachmentName,
      )}`,
    );
    expect(finalTarballKey(publish, attemptId)).toBe(
      `packages/${encodeURIComponent(publish.packageName)}/1.0.0/${attemptId}/${encodeURIComponent(
        publish.tarball.attachmentName,
      )}`,
    );
  });

  it('persists a new package version with Effect SQL metadata and an R2 tarball', async () => {
    const packageName = `pkg-${crypto.randomUUID()}`;
    const publish = await expectValidatedPublish(packageName, '1.0.0');
    const activated = await activateOutcome(testEnv, {
      publish,
      tokenId: null,
      actor: 'vitest',
      ipAddress: 'ipaddress',
      userAgent: 'vitest',
    });
    expect(activated.ok).toBe(true);

    if (!activated.ok) {
      throw new Error(activated.reason);
    }

    expect(activated.attemptId).toMatch(/^pub_[A-Za-z0-9]{21}$/);

    const object = await testEnv.BUCKET.get(activated.tarballKey);
    const metadata = await runRegistry(testEnv, getPackageMetadata(packageName, 'full'));
    const tarball = await runRegistry(
      testEnv,
      getTarballMetadata(packageName, publish.tarball.attachmentName),
    );
    const db = createDb(testEnv);
    const versionRow = await runSql(
      Sql.readFirst(
        packageVersions,
        db`SELECT *
FROM "npm_package_versions"
WHERE (("npm_package_versions"."package_name" = ${packageName}) AND ("npm_package_versions"."version" = ${'1.0.0'})) LIMIT ${1}`,
      ),
    );

    expect(object).not.toBeNull();
    await expect(object?.arrayBuffer()).resolves.toEqual(
      packageArchive(packageName, '1.0.0').buffer,
    );
    expect(metadata?.metadataRev).toBe(activated.metadataRev);
    expect(tarball).toMatchObject({
      packageName,
      version: '1.0.0',
      attachmentName: publish.tarball.attachmentName,
      contentType: 'application/octet-stream',
      r2Key: activated.tarballKey,
      length: publish.tarball.length,
      sha1: publish.tarball.sha1,
      sha512Integrity: publish.tarball.sha512Integrity,
    });

    const body = expectRecord(metadata?.body);
    const versions = expectRecord(body.versions);
    const version = expectRecord(versions['1.0.0']);
    const dist = expectRecord(version.dist);

    expect(body.name).toBe(packageName);
    expect(body['dist-tags']).toEqual({ latest: '1.0.0' });
    expect(dist.tarball).toBe(
      `${testEnv.NPM_REGISTRY_PUBLIC_URL}/${encodeURIComponent(packageName)}/-/${encodeURIComponent(
        publish.tarball.attachmentName,
      )}`,
    );
    expect(dist.shasum).toBe(publish.tarball.sha1);
    expect(dist.integrity).toBe(publish.tarball.sha512Integrity);
    expect(versionRow?.readmeR2Key).toContain('/README.md');
    expect(versionRow?.readmeFilename).toBe('README.md');
    expect(versionRow?.readmeLength).toBeGreaterThan(0);
    expect(parseJsonRecord(versionRow?.manifestSummaryJson ?? '{}')).toMatchObject({
      homepage: 'https://example.test/pkg',
    });
    expect(await testEnv.BUCKET.get(versionRow?.readmeR2Key ?? '')).not.toBeNull();
  });

  it('preserves latest_version when publishing a non-latest tag for an existing package', async () => {
    const packageName = `pkg-${crypto.randomUUID()}`;
    const latestPublish = await expectValidatedPublish(packageName, '1.0.0');
    const latestActivation = await activateOutcome(testEnv, {
      publish: latestPublish,
      tokenId: null,
      actor: 'vitest',
    });
    const betaDocument = publishDocument(packageName, '2.0.0');
    betaDocument['dist-tags'] = { beta: '2.0.0' };
    const betaPublish = await expectValidatedPublishDocument(packageName, betaDocument);
    const betaActivation = await activateOutcome(testEnv, {
      publish: betaPublish,
      tokenId: null,
      actor: 'vitest',
    });
    const db = createDb(testEnv);
    const packageRow = await runSql(
      Sql.first(
        { latestVersion: packages.fields.latestVersion },
        db`SELECT "npm_packages"."latest_version" AS "latestVersion"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${packageName} LIMIT ${1}`,
      ),
    );
    const metadata = await runRegistry(testEnv, getPackageMetadata(packageName, 'full'));
    const body = expectRecord(metadata?.body);

    expect(latestActivation.ok).toBe(true);
    expect(betaActivation.ok).toBe(true);
    expect(packageRow?.latestVersion).toBe('1.0.0');
    expect(body['dist-tags']).toEqual({ beta: '2.0.0', latest: '1.0.0' });
  });

  it('persists sigstore provenance sidecars in R2 and attachment metadata', async () => {
    const packageName = `pkg-${crypto.randomUUID()}`;
    const document = publishDocument(packageName, '1.0.0');
    const provenanceName = `${packageName}-1.0.0.sigstore`;
    const bundle = await provenanceBundle(packageName, '1.0.0');
    document._attachments[provenanceName] = clientProvenanceAttachment(bundle);
    const validation = await validateOutcome({
      routePackageName: packageName,
      document,
      maxPublishBytes: 4096,
      maxReadmeBytes: 1024,
    });
    if (!validation.ok) {
      throw new Error(validation.reason);
    }

    const activated = await activateOutcome(testEnv, {
      publish: validation.value,
      tokenId: null,
      actor: 'vitest',
      ipAddress: 'ipaddress',
      userAgent: 'vitest',
    });
    expect(activated.ok).toBe(true);

    const db = createDb(testEnv);
    const provenance = await runSql(
      Sql.readFirst(
        attachments,
        db`SELECT *
FROM "npm_attachments"
WHERE (("npm_attachments"."package_name" = ${packageName}) AND ("npm_attachments"."version" = ${'1.0.0'}) AND ("npm_attachments"."kind" = ${'provenance'})) LIMIT ${1}`,
      ),
    );
    expect(provenance).toMatchObject({
      packageName,
      version: '1.0.0',
      kind: 'provenance',
      attachmentName: provenanceName,
      contentType: SIGSTORE_V03,
      length: bundle.byteLength,
      sha1: null,
      sha512Integrity: null,
    });

    const object = provenance === undefined ? null : await testEnv.BUCKET.get(provenance.r2Key);
    expect(object).not.toBeNull();
    await expect(object?.arrayBuffer()).resolves.toEqual(bundle.buffer);
  });

  it('stores readmes under a key that cannot collide with attachment names', async () => {
    const packageName = `pkg-${crypto.randomUUID()}`;
    const document = publishDocument(packageName, '1.0.0');
    const attachmentName = `${packageName}-1.0.0.tgz`;
    document.readme = '# colliding readme';
    document.readmeFilename = attachmentName;
    const publish = await expectValidatedPublishDocument(packageName, document);
    const activated = await activateOutcome(testEnv, {
      publish,
      tokenId: null,
      actor: 'vitest',
    });
    expect(activated.ok).toBe(true);

    if (!activated.ok) {
      throw new Error(activated.reason);
    }

    const db = createDb(testEnv);
    const version = await runSql(
      Sql.readFirst(
        packageVersions,
        db`SELECT *
FROM "npm_package_versions"
WHERE (("npm_package_versions"."package_name" = ${packageName}) AND ("npm_package_versions"."version" = ${'1.0.0'})) LIMIT ${1}`,
      ),
    );
    const tarballObject = await testEnv.BUCKET.get(activated.tarballKey);
    const readmeObject = await testEnv.BUCKET.get(version?.readmeR2Key ?? '');

    expect(version?.readmeR2Key).toContain(`/readme/${encodeURIComponent(attachmentName)}`);
    expect(version?.readmeR2Key).not.toBe(activated.tarballKey);
    expect(tarballObject).not.toBeNull();
    await expect(tarballObject?.arrayBuffer()).resolves.toEqual(
      packageArchive(packageName, '1.0.0').buffer,
    );
    expect(readmeObject).not.toBeNull();
  });

  it('rejects duplicate package versions before writing another tarball', async () => {
    const packageName = `pkg-${crypto.randomUUID()}`;
    const publish = await expectValidatedPublish(packageName, '1.0.0');
    const first = await activateOutcome(testEnv, { publish, tokenId: null });
    const second = await activateOutcome(testEnv, { publish, tokenId: null });

    expect(first.ok).toBe(true);
    expect(second).toMatchObject({
      ok: false,
      status: 409,
      code: 'E_VERSION_EXISTS',
    });
  });

  it('does not leave an active version when the activation batch fails', async () => {
    const packageName = `pkg-publish-batch-fail-${crypto.randomUUID()}`;
    const publish = await expectValidatedPublish(packageName, '1.0.0');
    const envWithFailingBatch: Env = {
      ...testEnv,
      DB: createDbThatFailsOnBatch(testEnv.DB, /audit_logs/i),
    };
    const activated = await activateOutcome(envWithFailingBatch, {
      publish,
      tokenId: null,
      actor: 'vitest',
    });
    const version = await testEnv.DB.prepare(
      'SELECT status FROM npm_package_versions WHERE package_name = ? AND version = ?',
    )
      .bind(packageName, '1.0.0')
      .first<{ status: string }>();

    expect(activated).toMatchObject({ ok: false });
    expect(version?.status ?? null).not.toBe('active');
  });

  it('keeps publish activation successful when search indexing fails', async () => {
    const packageName = `pkg-publish-index-fail-${crypto.randomUUID()}`;
    const publish = await expectValidatedPublish(packageName, '1.0.0');
    const envWithFailingSearch: Env = {
      ...testEnv,
      DB: createDbThatFailsOnPreparedStatement(testEnv.DB, /npm_search_tokens/i),
    };
    const activated = await activateOutcome(envWithFailingSearch, {
      publish,
      tokenId: null,
      actor: 'vitest',
    });
    const version = await testEnv.DB.prepare(
      'SELECT status FROM npm_package_versions WHERE package_name = ? AND version = ?',
    )
      .bind(packageName, '1.0.0')
      .first<{ status: string }>();

    expect(activated).toMatchObject({ ok: true });
    expect(version?.status).toBe('active');
  });

  it('activates a version when another first publish creates the package row first', async () => {
    const packageName = `pkg-${crypto.randomUUID()}`;
    const publish = await expectValidatedPublish(packageName, '1.0.0');
    const racedEnv: Env = {
      ...testEnv,
      DB: insertPackageBeforePackageInsert(testEnv.DB, packageName),
    };
    const result = await activateOutcome(racedEnv, { publish, tokenId: null });
    expect(result).toMatchObject({ ok: true });

    if (!result.ok) {
      throw new Error(result.reason);
    }

    const metadata = await runRegistry(testEnv, getPackageMetadata(packageName, 'full'));
    const body = expectRecord(metadata?.body);
    const versions = expectRecord(body.versions);
    expect(versions['1.0.0']).toEqual(expect.any(Object));
    expect(metadata?.metadataRev).toBe(result.metadataRev);
  });

  it('cleans final R2 objects when activation fails after upload', async () => {
    const packageName = `pkg-${crypto.randomUUID()}`;
    const publish = await expectValidatedPublish(packageName, '1.0.0');
    let activationRowReads = 0;
    // The second package read comes after every upload and before the activation batch.
    const result = await activateOutcome(testEnv, { publish, tokenId: null }, (database) =>
      Database.of({
        ...database,
        query: (operation, run) =>
          operation === 'packages.activationRow' && ++activationRowReads === 2
            ? Effect.fail(
                new DatabaseError({
                  operation,
                  cause: new Error('forced activation read failure'),
                }),
              )
            : database.query(operation, run),
      }),
    );
    expect(result).toMatchObject({
      ok: false,
      status: 500,
      code: 'E_STORAGE_FAILED',
    });
    if (result.ok || result.attemptId === undefined) {
      throw new Error('expected failed activation attempt id');
    }

    await expect(
      testEnv.BUCKET.get(finalTarballKey(publish, result.attemptId)),
    ).resolves.toBeNull();
    await expect(
      testEnv.BUCKET.get(
        `packages/${encodeURIComponent(packageName)}/1.0.0/${result.attemptId}/readme/README.md`,
      ),
    ).resolves.toBeNull();
  });

  it.each([
    {
      failure: 'a database error',
      fail: () =>
        Effect.fail(
          new DatabaseError({
            operation: 'publish.activate',
            cause: new Error('Network connection lost'),
          }),
        ),
    },
    { failure: 'a defect', fail: () => Effect.die(new Error('defect after commit')) },
  ])(
    'keeps a committed version installable when $failure hides the activation result',
    async ({ fail }) => {
      const packageName = `pkg-unobserved-${crypto.randomUUID()}`;
      const document = publishDocument(packageName, '1.0.0');
      const provenanceName = `${packageName}-1.0.0.sigstore`;
      document._attachments[provenanceName] = clientProvenanceAttachment(
        await provenanceBundle(packageName, '1.0.0'),
      );
      const publish = await expectValidatedPublishDocument(packageName, document);
      // The real batch commits, then its result is lost.
      const result = await activateOutcome(testEnv, { publish, tokenId: null }, (database) =>
        Database.of({
          ...database,
          query: (operation, run) =>
            operation === 'publish.activate'
              ? database.query(operation, run).pipe(Effect.andThen(fail()))
              : database.query(operation, run),
        }),
      );
      // npm sees the generic server error, as for any failed activation.
      expect(result).toMatchObject({
        ok: false,
        status: 500,
        code: 'E_STORAGE_FAILED',
        reason: 'failed to activate package publish',
        attemptId: expect.any(String),
      });
      const attemptId = result.ok ? '' : (result.attemptId ?? '');
      const attempt = await testEnv.DB.prepare(
        'SELECT status FROM npm_publish_attempts WHERE id = ?',
      )
        .bind(attemptId)
        .first<{ status: string }>();
      expect(attempt?.status).toBe('active');
      const objects = await testEnv.BUCKET.list({
        prefix: `packages/${encodeURIComponent(packageName)}/1.0.0/${attemptId}/`,
      });
      expect(objects.objects.map((object) => object.key).toSorted()).toEqual(
        [
          finalTarballKey(publish, attemptId),
          `packages/${encodeURIComponent(packageName)}/1.0.0/${attemptId}/${encodeURIComponent(provenanceName)}`,
          `packages/${encodeURIComponent(packageName)}/1.0.0/${attemptId}/readme/README.md`,
        ].toSorted(),
      );
      // The staging copies are never referenced, so they go either way.
      expect((await testEnv.BUCKET.list({ prefix: `_staging/${attemptId}/` })).objects).toEqual([]);
      const failureEvents = await runSql(
        Sql.rows(
          { id: auditLogs.fields.id },
          createDb(testEnv)`SELECT "audit_logs"."id"
FROM "audit_logs"
WHERE (("audit_logs"."artifact_name" = ${packageName}) AND ("audit_logs"."event_type" = ${'npm.package.publish.failure'}))`,
        ),
      );
      expect(failureEvents).toEqual([]);

      const install = await fetchWithRegistryAuthDisabled(
        testEnv,
        `/${encodeURIComponent(packageName)}/-/${encodeURIComponent(publish.tarball.attachmentName)}`,
      );
      expect(install.status).toBe(200);
      expect(new Uint8Array(await install.arrayBuffer())).toEqual(
        packageArchive(packageName, '1.0.0'),
      );
      // npm retries a failed publish; the version exists, so the retry gets the usual conflict.
      await expect(activateOutcome(testEnv, { publish, tokenId: null })).resolves.toMatchObject({
        ok: false,
        status: 409,
        code: 'E_VERSION_EXISTS',
      });

      // The abandoned-publish sweep never touches an activated attempt.
      await runRegistry(testEnv, runNpmCleanup(Math.floor(Date.now() / 1000) + 2 * 86_400));
      const swept = await testEnv.BUCKET.list({
        prefix: `packages/${encodeURIComponent(packageName)}/1.0.0/${attemptId}/`,
      });
      expect(swept.objects).toHaveLength(3);
    },
  );

  it('leaves the objects of an activation that did not commit to the abandoned-publish sweep', async () => {
    const packageName = `pkg-unwritten-${crypto.randomUUID()}`;
    const publish = await expectValidatedPublish(packageName, '1.0.0');
    const result = await activateOutcome(testEnv, { publish, tokenId: null }, (database) =>
      Database.of({
        ...database,
        query: (operation, run) =>
          operation === 'publish.activate'
            ? Effect.fail(
                new DatabaseError({ operation, cause: new Error('Network connection lost') }),
              )
            : database.query(operation, run),
      }),
    );
    expect(result).toMatchObject({ ok: false, status: 500, code: 'E_STORAGE_FAILED' });
    const attemptId = result.ok ? '' : (result.attemptId ?? '');
    const prefix = `packages/${encodeURIComponent(packageName)}/1.0.0/${attemptId}/`;
    const attempt = () =>
      testEnv.DB.prepare('SELECT status, error_code FROM npm_publish_attempts WHERE id = ?')
        .bind(attemptId)
        .first<{ status: string; error_code: string | null }>();
    // Nothing proves the batch did not commit, so the attempt and its objects wait for the sweep.
    expect(await attempt()).toEqual({ status: 'r2_uploaded', error_code: null });
    expect((await testEnv.BUCKET.list({ prefix })).objects).toHaveLength(2);
    expect((await testEnv.BUCKET.list({ prefix: `_staging/${attemptId}/` })).objects).toEqual([]);

    await runRegistry(testEnv, runNpmCleanup(Math.floor(Date.now() / 1000) + 2 * 86_400));
    expect(await attempt()).toEqual({ status: 'failed', error_code: 'E_ABANDONED' });
    expect((await testEnv.BUCKET.list({ prefix })).objects).toEqual([]);
    // The version was never activated, so the same publish now succeeds.
    await expect(activateOutcome(testEnv, { publish, tokenId: null })).resolves.toMatchObject({
      ok: true,
    });
  });

  it('removes the published objects when a duplicate version rolls the activation batch back', async () => {
    const packageName = `pkg-${crypto.randomUUID()}`;
    await expect(
      activateOutcome(testEnv, {
        publish: await expectValidatedPublish(packageName, '1.0.0'),
        tokenId: null,
      }),
    ).resolves.toMatchObject({ ok: true });
    const publish = await expectValidatedPublish(packageName, '2.0.0');
    const racedEnv: Env = {
      ...testEnv,
      DB: insertDuplicateVersionOnVersionInsert(testEnv.DB, packageName, publish.version),
    };
    const result = await activateOutcome(racedEnv, { publish, tokenId: null });
    expect(result).toMatchObject({
      ok: false,
      status: 409,
      code: 'E_VERSION_EXISTS',
      attemptId: expect.any(String),
    });
    const attemptId = result.ok ? '' : (result.attemptId ?? '');
    const attempt = await testEnv.DB.prepare(
      'SELECT status, error_code FROM npm_publish_attempts WHERE id = ?',
    )
      .bind(attemptId)
      .first<{ status: string; error_code: string | null }>();
    expect(attempt).toEqual({ status: 'failed', error_code: 'E_VERSION_EXISTS' });
    expect(
      (
        await testEnv.BUCKET.list({
          prefix: `packages/${encodeURIComponent(packageName)}/2.0.0/${attemptId}/`,
        })
      ).objects,
    ).toEqual([]);
    expect((await testEnv.BUCKET.list({ prefix: `_staging/${attemptId}/` })).objects).toEqual([]);
  });

  it('writes an audit event when publish activation fails', async () => {
    const packageName = `pkg-${crypto.randomUUID()}`;
    const publish = await expectValidatedPublish(packageName, '1.0.0');
    const failingEnv: Env = {
      ...testEnv,
      BUCKET: wrapBucketPut(testEnv.BUCKET, (key) => {
        if (
          key.startsWith(`packages/${encodeURIComponent(packageName)}/1.0.0/`) &&
          key.endsWith('.tgz')
        ) {
          throw new Error('simulated final upload failure');
        }
      }),
    };
    const result = await activateOutcome(failingEnv, {
      publish,
      tokenId: null,
      actor: 'audit-actor',
      ipAddress: 'ipaddress',
      userAgent: 'vitest',
    });
    expect(result).toMatchObject({
      ok: false,
      status: 500,
      code: 'E_STORAGE_FAILED',
      attemptId: expect.any(String),
    });

    const db = createDb(testEnv);
    const eventRows = await runSql(
      Sql.rows(
        {
          eventType: auditLogs.fields.eventType,
          actorType: auditLogs.fields.actorType,
          actor: auditLogs.fields.actorLabel,
          tokenId: auditLogs.fields.actorTokenId,
          packageName: auditLogs.fields.artifactName,
          version: auditLogs.fields.artifactReference,
          ipAddress: auditLogs.fields.ipAddress,
          userAgent: auditLogs.fields.userAgent,
          payloadJson: auditLogs.fields.payloadJson,
        },
        db`SELECT "audit_logs"."event_type" AS "eventType",
  "audit_logs"."actor_type" AS "actorType",
  "audit_logs"."actor_label" AS "actor",
  "audit_logs"."actor_token_id" AS "tokenId",
  "audit_logs"."artifact_name" AS "packageName",
  "audit_logs"."artifact_reference" AS "version",
  "audit_logs"."ip_address" AS "ipAddress",
  "audit_logs"."user_agent" AS "userAgent",
  "audit_logs"."payload_json" AS "payloadJson"
FROM "audit_logs"
WHERE (("audit_logs"."artifact_name" = ${packageName}) AND ("audit_logs"."event_type" = ${'npm.package.publish.failure'}))`,
      ),
    );
    expect(eventRows).toHaveLength(1);
    expect(eventRows[0]).toMatchObject({
      eventType: 'npm.package.publish.failure',
      actorType: 'system',
      actor: 'audit-actor',
      tokenId: null,
      packageName,
      version: '1.0.0',
      ipAddress: 'ipaddress',
      userAgent: 'vitest',
    });
    expect(parseJsonRecord(eventRows[0]?.payloadJson ?? '{}')).toMatchObject({
      attemptId: result.attemptId,
      errorCode: 'E_STORAGE_FAILED',
      errorMessage: 'simulated final upload failure',
    });
  });

  it('rolls back D1 activation rows when late activation statements fail', async () => {
    const packageName = `pkg-${crypto.randomUUID()}`;
    const publish = await expectValidatedPublish(packageName, '1.0.0');
    const failingEnv: Env = {
      ...testEnv,
      DB: createDbThatFailsOnBatch(testEnv.DB, /audit_logs/i),
    };
    const result = await activateOutcome(failingEnv, {
      publish,
      tokenId: null,
    });
    const db = createDb(testEnv);
    const attachment = await runSql(
      Sql.first(
        { id: attachments.fields.id },
        db`SELECT "npm_attachments"."id"
FROM "npm_attachments"
WHERE (("npm_attachments"."package_name" = ${packageName}) AND ("npm_attachments"."version" = ${'1.0.0'}) AND ("npm_attachments"."kind" = ${'tarball'})) LIMIT ${1}`,
      ),
    );
    const version = await runSql(
      Sql.first(
        { status: packageVersions.fields.status },
        db`SELECT "npm_package_versions"."status"
FROM "npm_package_versions"
WHERE (("npm_package_versions"."package_name" = ${packageName}) AND ("npm_package_versions"."version" = ${'1.0.0'})) LIMIT ${1}`,
      ),
    );

    expect(result).toMatchObject({
      ok: false,
      status: 500,
      code: 'E_STORAGE_FAILED',
    });
    expect(attachment).toBeUndefined();
    expect(version).toBeUndefined();
  });

  it('uses attempt-specific final R2 keys for concurrent publishes of the same version', async () => {
    const packageName = `pkg-${crypto.randomUUID()}`;
    const publish = await expectValidatedPublish(packageName, '1.0.0');
    const first = await activateOutcome(testEnv, { publish, tokenId: null });
    expect(first.ok).toBe(true);

    if (!first.ok) {
      throw new Error(first.reason);
    }

    const firstObjectBeforeDuplicate = await testEnv.BUCKET.get(first.tarballKey);
    const second = await activateOutcome(testEnv, { publish, tokenId: null });
    const firstObjectAfterDuplicate = await testEnv.BUCKET.get(first.tarballKey);

    expect(firstObjectBeforeDuplicate).not.toBeNull();
    expect(second).toMatchObject({
      ok: false,
      status: 409,
      code: 'E_VERSION_EXISTS',
    });
    expect(firstObjectAfterDuplicate).not.toBeNull();
    expect(first.tarballKey).toMatch(
      new RegExp(`^packages/${encodeURIComponent(packageName)}/1\\.0\\.0/pub_[A-Za-z0-9]{21}/`),
    );
  });

  it('keeps a visibility change made between the activation read and the activation write', async () => {
    const packageName = `pkg-${crypto.randomUUID()}`;
    const first = await activateOutcome(testEnv, {
      publish: await expectValidatedPublish(packageName, '1.0.0'),
      tokenId: null,
    });
    expect(first.ok).toBe(true);
    await expectPackageVisibility(packageName, 'public');

    const publish = await expectValidatedPublish(packageName, '1.1.0');
    const exit = await runRegistry(
      testEnv,
      Effect.gen(function* () {
        const database = yield* Database;
        // The publish has read the package as public; an authorized user now makes it private.
        const racing = Database.of({
          ...database,
          query: (operation, run) =>
            operation === 'publish.activate'
              ? database
                  .d1('test.set_private', (binding) =>
                    binding
                      .prepare('UPDATE npm_packages SET visibility = ? WHERE name = ?')
                      .bind('private', packageName)
                      .run(),
                  )
                  .pipe(Effect.andThen(database.query(operation, run)))
              : database.query(operation, run),
        });
        return yield* Effect.exit(
          activatePublish({ publish, tokenId: null }).pipe(Effect.provideService(Database, racing)),
        );
      }),
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    await expectPackageVisibility(packageName, 'private');
  });

  it('keeps a default-private first publish private when a racing public first publish inserted the row', async () => {
    const packageName = `${(await seedOrganization()).scope}/pkg-${crypto.randomUUID()}`;
    const publicDocument = publishDocument(packageName, '1.0.0');
    publicDocument.access = 'public';
    const publicPublish = await expectValidatedPublishDocument(packageName, publicDocument);
    const privatePublish = await expectValidatedPublish(packageName, '1.1.0');
    expect(publicPublish.visibility).toBe('public');
    expect(privatePublish.visibility).toBe('private');

    let raceOutcome: Awaited<ReturnType<typeof activateOutcome>> | undefined;
    const exit = await runRegistry(
      testEnv,
      Effect.gen(function* () {
        const database = yield* Database;
        // Both publishes read "no package"; the public one commits its activation batch first.
        const racing = Database.of({
          ...database,
          query: (operation, run) =>
            operation === 'publish.activate' && raceOutcome === undefined
              ? Effect.promise(async () => {
                  raceOutcome = await activateOutcome(testEnv, {
                    publish: publicPublish,
                    tokenId: null,
                  });
                }).pipe(Effect.andThen(database.query(operation, run)))
              : database.query(operation, run),
        });
        return yield* Effect.exit(
          activatePublish({ publish: privatePublish, tokenId: null, actor: 'race-actor' }).pipe(
            Effect.provideService(Database, racing),
          ),
        );
      }),
    );
    expect(raceOutcome?.ok).toBe(true);
    expect(Exit.isSuccess(exit)).toBe(true);
    await expectPackageVisibility(packageName, 'private');
    const events = await runSql(
      Sql.rows(
        {
          actor: auditLogs.fields.actorLabel,
          reference: auditLogs.fields.artifactReference,
          payloadJson: auditLogs.fields.payloadJson,
        },
        createDb(
          testEnv,
        )`SELECT "audit_logs"."actor_label" AS "actor", "audit_logs"."artifact_reference" AS "reference", "audit_logs"."payload_json" AS "payloadJson"
FROM "audit_logs"
WHERE (("audit_logs"."artifact_name" = ${packageName}) AND ("audit_logs"."event_type" = ${'npm.package.visibility.changed'}))`,
      ),
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor: 'race-actor', reference: '1.1.0' });
    expect(parseJsonRecord(events[0]!.payloadJson)).toEqual({
      previousVisibility: 'public',
      visibility: 'private',
    });
  });

  it('records the visibility audit row from the row it changes, not from the activation snapshot', async () => {
    const packageName = `pkg-${crypto.randomUUID()}`;
    const first = await activateOutcome(testEnv, {
      publish: await expectValidatedPublish(packageName, '1.0.0'),
      tokenId: null,
    });
    expect(first.ok).toBe(true);
    const restrictedDocument = publishDocument(packageName, '1.1.0');
    restrictedDocument.access = 'restricted';
    const restricted = await expectValidatedPublishDocument(packageName, restrictedDocument);

    const exit = await runRegistry(
      testEnv,
      Effect.gen(function* () {
        const database = yield* Database;
        // The restricted publish read the package as public; it is made private before the batch.
        const racing = Database.of({
          ...database,
          query: (operation, run) =>
            operation === 'publish.activate'
              ? database
                  .d1('test.set_private', (binding) =>
                    binding
                      .prepare('UPDATE npm_packages SET visibility = ? WHERE name = ?')
                      .bind('private', packageName)
                      .run(),
                  )
                  .pipe(Effect.andThen(database.query(operation, run)))
              : database.query(operation, run),
        });
        return yield* Effect.exit(
          activatePublish({ publish: restricted, tokenId: null }).pipe(
            Effect.provideService(Database, racing),
          ),
        );
      }),
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    await expectPackageVisibility(packageName, 'private');
    const events = await runSql(
      Sql.rows(
        { id: auditLogs.fields.id },
        createDb(testEnv)`SELECT "audit_logs"."id"
FROM "audit_logs"
WHERE (("audit_logs"."artifact_name" = ${packageName}) AND ("audit_logs"."event_type" = ${'npm.package.visibility.changed'}))`,
      ),
    );
    expect(events).toEqual([]);
  });

  it('does not write a visibility audit row for a first publish that creates the package private', async () => {
    const packageName = `${(await seedOrganization()).scope}/pkg-${crypto.randomUUID()}`;
    const outcome = await activateOutcome(testEnv, {
      publish: await expectValidatedPublish(packageName, '1.0.0'),
      tokenId: null,
    });
    expect(outcome.ok).toBe(true);
    await expectPackageVisibility(packageName, 'private');
    const events = await runSql(
      Sql.rows(
        { id: auditLogs.fields.id },
        createDb(testEnv)`SELECT "audit_logs"."id"
FROM "audit_logs"
WHERE (("audit_logs"."artifact_name" = ${packageName}) AND ("audit_logs"."event_type" = ${'npm.package.visibility.changed'}))`,
      ),
    );
    expect(events).toEqual([]);
  });

  it('lets interruption through instead of recording a failed publish', async () => {
    const packageName = `pkg-${crypto.randomUUID()}`;
    const publish = await expectValidatedPublish(packageName, '1.0.0');
    const storage = makeObjectStorage(testEnv.BUCKET);
    const interruptingStorage = ObjectStorage.of({
      ...storage,
      put: (key, value, options) =>
        key.includes('/pub_') ? Effect.interrupt : storage.put(key, value, options),
    });
    const exit = await runRegistry(
      testEnv,
      Effect.exit(
        activatePublish({ publish, tokenId: null }).pipe(
          Effect.provideService(ObjectStorage, interruptingStorage),
        ),
      ),
    );
    const attempts = await runSql(
      Sql.rows(
        { status: publishAttempts.fields.status },
        createDb(testEnv)`SELECT "npm_publish_attempts"."status"
FROM "npm_publish_attempts"
WHERE "npm_publish_attempts"."package_name" = ${packageName}`,
      ),
    );
    const failureEvents = await runSql(
      Sql.rows(
        { id: auditLogs.fields.id },
        createDb(testEnv)`SELECT "audit_logs"."id"
FROM "audit_logs"
WHERE (("audit_logs"."artifact_name" = ${packageName}) AND ("audit_logs"."event_type" = ${'npm.package.publish.failure'}))`,
      ),
    );

    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(attempts.map((attempt) => attempt.status)).not.toContain('failed');
    expect(failureEvents).toEqual([]);
  });

  it('logs the cause when activation fails with a server error', async () => {
    const packageName = `pkg-${crypto.randomUUID()}`;
    const publish = await expectValidatedPublish(packageName, '1.0.0');
    const storage = makeObjectStorage(testEnv.BUCKET);
    const failure = new Error('simulated R2 outage');
    const failingStorage = ObjectStorage.of({
      ...storage,
      put: (key, value, options) =>
        key.includes('/pub_')
          ? Effect.fail(new StorageError({ operation: 'put', key, cause: failure }))
          : storage.put(key, value, options),
    });
    const logged: Array<{ level: string; message: unknown; error: unknown }> = [];
    const logger = Logger.make<unknown, void>(({ logLevel, message, cause }) => {
      logged.push({
        level: logLevel,
        message,
        error: cause.reasons.length > 0 ? Cause.squash(cause) : undefined,
      });
    });
    const exit = await runRegistry(
      testEnv,
      Effect.exit(
        activatePublish({ publish, tokenId: null }).pipe(
          Effect.provideService(ObjectStorage, failingStorage),
          Effect.provide(Logger.layer([logger])),
        ),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(logged).toContainEqual({
      level: 'Error',
      message: ['npm publish activation failed'],
      error: expect.objectContaining({ _tag: 'StorageError', cause: failure }),
    });
  });

  it('rejects a scoped publish when its organization is missing before creating a publish attempt', async () => {
    const packageName = `@missing-${crypto.randomUUID()}/pkg`;
    const publish = await expectValidatedPublish(packageName, '1.0.0');
    const activated = await activateOutcome(testEnv, {
      publish,
      tokenId: null,
      actor: 'vitest',
    });
    const db = createDb(testEnv);
    const attempts = await runSql(
      Sql.rows(
        { id: publishAttempts.fields.id },
        db`SELECT "npm_publish_attempts"."id"
FROM "npm_publish_attempts"
WHERE "npm_publish_attempts"."package_name" = ${packageName}`,
      ),
    );

    expect(activated).toMatchObject({
      ok: false,
      status: 403,
      code: 'E_ORGANIZATION_REQUIRED',
    });
    expect(attempts).toEqual([]);
  });

  it('associates the first scoped publish with its active organization and audits the association', async () => {
    const organization = await seedOrganization();
    const packageName = `${organization.scope}/pkg-${crypto.randomUUID()}`;
    const publish = await expectValidatedPublish(packageName, '1.0.0');
    const activated = await activateOutcome(testEnv, {
      publish,
      tokenId: null,
      actor: 'vitest',
      ipAddress: 'ipaddress',
      userAgent: 'vitest',
    });
    expect(activated.ok).toBe(true);

    const db = createDb(testEnv);
    const packageRow = await runSql(
      Sql.first(
        {
          organizationId: packages.fields.organizationId,
          scope: packages.fields.scope,
        },
        db`SELECT "npm_packages"."organization_id" AS "organizationId", "npm_packages"."scope"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${packageName} LIMIT ${1}`,
      ),
    );
    const eventRows = await runSql(
      Sql.rows(
        {
          eventType: auditLogs.fields.eventType,
          targetType: auditLogs.fields.targetType,
          targetId: auditLogs.fields.targetId,
          payloadJson: auditLogs.fields.payloadJson,
        },
        db`SELECT "audit_logs"."event_type" AS "eventType",
  "audit_logs"."target_type" AS "targetType",
  "audit_logs"."target_id" AS "targetId",
  "audit_logs"."payload_json" AS "payloadJson"
FROM "audit_logs"
WHERE "audit_logs"."artifact_name" = ${packageName}`,
      ),
    );
    const publishEvent = eventRows.find((event) => event.eventType === 'npm.package.publish');
    const associationEvent = eventRows.find(
      (event) => event.eventType === 'npm.package.organization.associated',
    );

    expect(packageRow).toEqual({
      organizationId: organization.id,
      scope: organization.scope,
    });
    expect(publishEvent).toBeDefined();
    expect(parseJsonRecord(publishEvent?.payloadJson ?? '{}')).toMatchObject({
      organizationId: organization.id,
      organizationScope: organization.scope,
    });
    expect(associationEvent).toMatchObject({
      targetType: 'organization',
      targetId: organization.id,
    });
    expect(parseJsonRecord(associationEvent?.payloadJson ?? '{}')).toMatchObject({
      attemptId: activated.attemptId,
      organizationId: organization.id,
      organizationScope: organization.scope,
      packageName,
      version: '1.0.0',
    });
  });

  it('rejects a scoped publish when its organization is archived', async () => {
    const organization = await seedOrganization({ status: 'archived' });
    const packageName = `${organization.scope}/pkg-${crypto.randomUUID()}`;
    const publish = await expectValidatedPublish(packageName, '1.0.0');
    await expect(activateOutcome(testEnv, { publish, tokenId: null })).resolves.toMatchObject({
      ok: false,
      status: 403,
      code: 'E_ORGANIZATION_ARCHIVED',
    });
  });

  it('rejects a scoped publish when stored package ownership conflicts with the resolved organization', async () => {
    const organization = await seedOrganization();
    const otherOrganization = await seedOrganization();
    const packageName = `${organization.scope}/pkg-${crypto.randomUUID()}`;
    const publish = await expectValidatedPublish(packageName, '1.0.0');
    const db = createDb(testEnv);
    // The composite FK prevents same-scope rows from pointing at a different
    // organization, so this valid row covers a stored scope/owner conflict.
    await runSql(
      db`INSERT INTO "npm_packages" ${db.insert({
        name: packageName,
        normalizedName: packageName,
        scope: otherOrganization.scope,
        organizationId: otherOrganization.id,
      })}`,
    );

    await expect(activateOutcome(testEnv, { publish, tokenId: null })).resolves.toMatchObject({
      ok: false,
      status: 409,
      code: 'E_ORGANIZATION_MISMATCH',
    });
  });

  it('rejects a scoped publish when a legacy package row has no stored scope', async () => {
    const organization = await seedOrganization();
    const packageName = `${organization.scope}/pkg-${crypto.randomUUID()}`;
    const publish = await expectValidatedPublish(packageName, '1.0.0');
    const db = createDb(testEnv);
    await runSql(
      db`INSERT INTO "npm_packages" ${db.insert({
        name: packageName,
        normalizedName: packageName,
        scope: null,
        organizationId: null,
      })}`,
    );

    await expect(activateOutcome(testEnv, { publish, tokenId: null })).resolves.toMatchObject({
      ok: false,
      status: 409,
      code: 'E_ORGANIZATION_MISMATCH',
    });
  });

  it('rejects and cleans up when an organization is archived before activation commits', async () => {
    const organization = await seedOrganization();
    const packageName = `${organization.scope}/pkg-${crypto.randomUUID()}`;
    const publish = await expectValidatedPublish(packageName, '1.0.0');
    const racedEnv: Env = {
      ...testEnv,
      DB: archiveOrganizationBeforeLateStatusCheck(testEnv.DB, organization.id),
    };
    const result = await activateOutcome(racedEnv, {
      publish,
      tokenId: null,
      actor: 'vitest',
    });
    const db = createDb(testEnv);
    const version = await runSql(
      Sql.first(
        { status: packageVersions.fields.status },
        db`SELECT "npm_package_versions"."status"
FROM "npm_package_versions"
WHERE (("npm_package_versions"."package_name" = ${packageName}) AND ("npm_package_versions"."version" = ${'1.0.0'})) LIMIT ${1}`,
      ),
    );
    const attempt =
      result.ok || result.attemptId === undefined
        ? null
        : await testEnv.DB.prepare(
            'SELECT status, error_code FROM npm_publish_attempts WHERE id = ?',
          )
            .bind(result.attemptId)
            .first<{ status: string; error_code: string | null }>();
    const finalObject =
      result.ok || result.attemptId === undefined
        ? null
        : await testEnv.BUCKET.get(finalTarballKey(publish, result.attemptId));

    expect(result).toMatchObject({
      ok: false,
      status: 403,
      code: 'E_ORGANIZATION_ARCHIVED',
      attemptId: expect.any(String),
    });
    expect(version).toBeUndefined();
    expect(attempt).toEqual({ status: 'failed', error_code: 'E_ORGANIZATION_ARCHIVED' });
    expect(finalObject).toBeNull();
  });

  it('returns conflict without applying package metadata from a raced duplicate publish', async () => {
    const packageName = `pkg-${crypto.randomUUID()}`;
    const firstPublish = await expectValidatedPublish(packageName, '1.0.0');
    await expect(
      activateOutcome(testEnv, { publish: firstPublish, tokenId: null }),
    ).resolves.toMatchObject({
      ok: true,
    });

    const duplicateDocument = publishDocument(packageName, '2.0.0');
    duplicateDocument.description = 'metadata from rejected publish';
    duplicateDocument.readme = '# rejected publish';
    const duplicatePublish = await expectValidatedPublishDocument(packageName, duplicateDocument);
    const racedEnv: Env = {
      ...testEnv,
      DB: insertDuplicateVersionOnVersionInsert(testEnv.DB, packageName, duplicatePublish.version),
    };
    const result = await activateOutcome(racedEnv, { publish: duplicatePublish, tokenId: null });
    const db = createDb(testEnv);
    const packageRow = await runSql(
      Sql.first(
        { description: packages.fields.description, readme: packages.fields.readme },
        db`SELECT "npm_packages"."description", "npm_packages"."readme"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${packageName} LIMIT ${1}`,
      ),
    );

    expect(result).toMatchObject({
      ok: false,
      status: 409,
      code: 'E_VERSION_EXISTS',
    });
    expect(packageRow).toMatchObject({
      description: 'fixture package',
      readme: null,
    });
  });

  it('persists first-publish visibility defaults for unscoped and scoped packages', async () => {
    const publicPackageName = `pkg-${crypto.randomUUID()}`;
    const organization = await seedOrganization();
    const privatePackageName = `${organization.scope}/pkg-${crypto.randomUUID()}`;
    const publicPublish = await expectValidatedPublish(publicPackageName, '1.0.0');
    const privatePublish = await expectValidatedPublish(privatePackageName, '1.0.0');

    const publicActivation = await activateOutcome(testEnv, {
      publish: publicPublish,
      tokenId: null,
    });
    const privateActivation = await activateOutcome(testEnv, {
      publish: privatePublish,
      tokenId: null,
    });

    expect(publicActivation.ok).toBe(true);
    expect(privateActivation.ok).toBe(true);

    const db = createDb(testEnv);
    const packageRows = await runSql(
      Sql.rows(
        { name: packages.fields.name, visibility: packages.fields.visibility },
        db`SELECT "npm_packages"."name", "npm_packages"."visibility"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${publicPackageName}
UNION SELECT "npm_packages"."name", "npm_packages"."visibility"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${privatePackageName}`,
      ),
    );
    expect(packageRows).toEqual(
      expect.arrayContaining([
        { name: publicPackageName, visibility: 'public' },
        { name: privatePackageName, visibility: 'private' },
      ]),
    );
  });

  it('preserves private visibility when publishing another default-public version', async () => {
    const packageName = `pkg-${crypto.randomUUID()}`;
    const firstDocument = publishDocument(packageName, '1.0.0');
    firstDocument.access = 'restricted';
    const firstPublish = await expectValidatedPublishDocument(packageName, firstDocument);
    const secondPublish = await expectValidatedPublish(packageName, '2.0.0');

    expect(firstPublish.visibility).toBe('private');
    expect(secondPublish.visibility).toBe('public');
    await expect(
      activateOutcome(testEnv, { publish: firstPublish, tokenId: null }),
    ).resolves.toMatchObject({
      ok: true,
    });
    await expect(
      activateOutcome(testEnv, { publish: secondPublish, tokenId: null }),
    ).resolves.toMatchObject({
      ok: true,
    });

    await expectPackageVisibility(packageName, 'private');
  });

  it('allows explicit restricted access to make an existing public package private', async () => {
    const packageName = `pkg-${crypto.randomUUID()}`;
    const firstPublish = await expectValidatedPublish(packageName, '1.0.0');
    const secondDocument = publishDocument(packageName, '2.0.0');
    secondDocument.access = 'restricted';
    const secondPublish = await expectValidatedPublishDocument(packageName, secondDocument);

    expect(firstPublish.visibility).toBe('public');
    expect(secondPublish.visibility).toBe('private');
    await expect(
      activateOutcome(testEnv, { publish: firstPublish, tokenId: null }),
    ).resolves.toMatchObject({
      ok: true,
    });
    await expect(
      activateOutcome(testEnv, { publish: secondPublish, tokenId: null }),
    ).resolves.toMatchObject({
      ok: true,
    });

    await expectPackageVisibility(packageName, 'private');
  });

  it('writes a visibility audit event when publish access changes existing package visibility', async () => {
    const packageName = `pkg-${crypto.randomUUID()}`;
    const firstPublish = await expectValidatedPublish(packageName, '1.0.0');
    const secondDocument = publishDocument(packageName, '2.0.0');
    secondDocument.access = 'restricted';
    const secondPublish = await expectValidatedPublishDocument(packageName, secondDocument);

    await expect(
      activateOutcome(testEnv, { publish: firstPublish, tokenId: null }),
    ).resolves.toMatchObject({
      ok: true,
    });
    await expect(
      activateOutcome(testEnv, { publish: secondPublish, tokenId: null, actor: 'audit-actor' }),
    ).resolves.toMatchObject({
      ok: true,
    });

    const db = createDb(testEnv);
    const eventRows = await runSql(
      Sql.rows(
        {
          eventType: auditLogs.fields.eventType,
          packageName: auditLogs.fields.artifactName,
          actor: auditLogs.fields.actorLabel,
          tokenId: auditLogs.fields.actorTokenId,
          payloadJson: auditLogs.fields.payloadJson,
        },
        db`SELECT "audit_logs"."event_type" AS "eventType",
  "audit_logs"."artifact_name" AS "packageName",
  "audit_logs"."actor_label" AS "actor",
  "audit_logs"."actor_token_id" AS "tokenId",
  "audit_logs"."payload_json" AS "payloadJson"
FROM "audit_logs"
WHERE (("audit_logs"."artifact_name" = ${packageName}) AND ("audit_logs"."event_type" = ${'npm.package.visibility.changed'}))`,
      ),
    );
    expect(eventRows).toHaveLength(1);
    expect(eventRows[0]).toMatchObject({
      eventType: 'npm.package.visibility.changed',
      packageName,
      actor: 'audit-actor',
      tokenId: null,
    });
    expect(parseJsonRecord(eventRows[0]?.payloadJson ?? '{}')).toMatchObject({
      visibility: 'private',
    });
  });

  it('preserves public visibility for scoped packages republished without access', async () => {
    const organization = await seedOrganization();
    const packageName = `${organization.scope}/pkg-${crypto.randomUUID()}`;
    const firstDocument = publishDocument(packageName, '1.0.0');
    firstDocument.access = 'public';
    const firstPublish = await expectValidatedPublishDocument(packageName, firstDocument);
    const secondPublish = await expectValidatedPublish(packageName, '2.0.0');

    expect(firstPublish.visibility).toBe('public');
    expect(secondPublish.visibility).toBe('private');
    expect(secondPublish.publishAccess).toBeNull();
    await expect(
      activateOutcome(testEnv, { publish: firstPublish, tokenId: null }),
    ).resolves.toMatchObject({
      ok: true,
    });
    await expect(
      activateOutcome(testEnv, { publish: secondPublish, tokenId: null }),
    ).resolves.toMatchObject({
      ok: true,
    });

    await expectPackageVisibility(packageName, 'public');
  });

  it('rejects excess or duplicate-unscoped sigstore provenance attachments', async () => {
    const organization = await seedOrganization();
    const packageName = `${organization.scope}/prov-cap`;
    const bundle = await provenanceBundle(packageName, '1.0.0');

    const tooMany = publishDocument(packageName, '1.0.0');
    for (let index = 0; index < 9; index += 1) {
      tooMany._attachments[`prov-${index}.sigstore`] = clientProvenanceAttachment(bundle);
    }

    const tooManyResult = await validateOutcome({
      routePackageName: packageName,
      document: tooMany,
      maxPublishBytes: 4096,
      maxReadmeBytes: 1024,
    });
    expect(tooManyResult).toMatchObject({ ok: false, status: 400, code: 'E_ATTACHMENT_INVALID' });

    const duplicateUnscoped = publishDocument(packageName, '1.0.0');
    duplicateUnscoped._attachments[`${packageName}-1.0.0.sigstore`] =
      clientProvenanceAttachment(bundle);
    duplicateUnscoped._attachments['prov-cap-1.0.0.sigstore'] = clientProvenanceAttachment(bundle);
    const duplicateResult = await validateOutcome({
      routePackageName: packageName,
      document: duplicateUnscoped,
      maxPublishBytes: 4096,
      maxReadmeBytes: 1024,
    });
    expect(duplicateResult).toMatchObject({ ok: false, status: 400, code: 'E_ATTACHMENT_INVALID' });
  });

  it('truncates UTF-8 strings with long U+FFFD runs in linear time without ReDoS', () => {
    const input = `${'\uFFFD'.repeat(87_380)}abccc`;
    const started = performance.now();
    const truncated = truncateUtf8(input, 262_144);
    const elapsedMs = performance.now() - started;
    expect(truncated).toBe(`${'\uFFFD'.repeat(87_380)}abcc`);
    expect(elapsedMs).toBeLessThan(1000);
    // A byte cut inside a 3-byte UTF-8 sequence produces a trailing U+FFFD that is trimmed cleanly.
    expect(truncateUtf8('a€', 2)).toBe('a');
  });

  it('enforces dist-tag length, URL-safety, and count caps during publish validation', async () => {
    const longTagDoc = publishDocument('pkg-a', '1.0.0');
    longTagDoc['dist-tags'] = { ['a'.repeat(65)]: '1.0.0' };
    expect(await validateForPkgA(longTagDoc)).toMatchObject({
      ok: false,
      status: 400,
      code: 'E_PUBLISH_INVALID',
    });

    const unsafeTagDoc = publishDocument('pkg-a', '1.0.0');
    unsafeTagDoc['dist-tags'] = { 'bad tag': '1.0.0' };
    expect(await validateForPkgA(unsafeTagDoc)).toMatchObject({
      ok: false,
      status: 400,
      code: 'E_PUBLISH_INVALID',
    });

    const tooManyTagsDoc = publishDocument('pkg-a', '1.0.0');
    tooManyTagsDoc['dist-tags'] = Object.fromEntries(
      Array.from({ length: 17 }, (_, index) => [`tag-${index}`, '1.0.0']),
    );
    expect(await validateForPkgA(tooManyTagsDoc)).toMatchObject({
      ok: false,
      status: 400,
      code: 'E_PUBLISH_INVALID',
    });
  });

  it('rejects oversized package metadata fields in buildPackageMetadata', async () => {
    const cases: Array<() => PublishDocument> = [
      () => ({ ...publishDocument('pkg-a', '1.0.0'), description: 'd'.repeat(4 * 1024 + 1) }),
      () => ({ ...publishDocument('pkg-a', '1.0.0'), readmeFilename: 'r'.repeat(257) }),
      () => {
        const doc = publishDocument('pkg-a', '1.0.0');
        return {
          ...doc,
          versions: {
            '1.0.0': {
              ...doc.versions['1.0.0']!,
              homepage: `https://example.test/${'h'.repeat(2 * 1024)}`,
            },
          },
        };
      },
      () => {
        const doc = publishDocument('pkg-a', '1.0.0');
        return {
          ...doc,
          versions: {
            '1.0.0': {
              ...doc.versions['1.0.0']!,
              license: 'L'.repeat(257),
            },
          },
        };
      },
      () => {
        const doc = publishDocument('pkg-a', '1.0.0');
        return {
          ...doc,
          versions: {
            '1.0.0': {
              ...doc.versions['1.0.0']!,
              keywords: ['k'.repeat(8 * 1024 + 1)],
            },
          },
        };
      },
      () => ({
        ...publishDocument('pkg-a', '1.0.0'),
        maintainers: [{ name: 'm'.repeat(16 * 1024 + 1) }],
      }),
    ];
    const outcomes = await Promise.all(
      cases.map((makeDocument) => validateForPkgA(makeDocument())),
    );
    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({
        ok: false,
        status: 400,
        code: 'E_PUBLISH_INVALID',
      });
    }
  });

  it('blocks non-admin oidc_session tokens from creating a new public package', async () => {
    const packageName = `oidc-public-${crypto.randomUUID()}`;
    const publish = await expectValidatedPublish(packageName, '1.0.0');
    const oidcToken = {
      id: 'tok-oidc-pub',
      name: 'ci-oidc',
      kind: 'oidc_session' as const,
      readonly: 0,
      canRead: 1,
      canPublish: 1,
      cidrWhitelistJson: '[]',
      ownerUserId: null,
      ownerRole: null,
      lastUsedAt: null,
    };
    const outcome = await activateOutcome(testEnv, {
      publish,
      tokenId: null,
      requestedBy: oidcToken,
    });
    expect(outcome).toMatchObject({
      ok: false,
      status: 403,
      reason: PUBLIC_PACKAGE_ADMIN_ONLY,
    });
  });

  it('aborts publish activation atomically when the owning organization is archived right before commit', async () => {
    const organization = await seedOrganization();
    const packageName = `${organization.scope}/org-race-${crypto.randomUUID()}`;
    const publish = await expectValidatedPublish(packageName, '1.0.0');

    let archived = false;
    const error = await runRegistry(
      testEnv,
      Effect.gen(function* () {
        const database = yield* Database;
        return yield* activatePublish({ publish, tokenId: null }).pipe(
          Effect.provideService(Database, {
            ...database,
            query: (operation, run) =>
              operation === 'publish.activate' && !archived
                ? Effect.gen(function* () {
                    archived = true;
                    yield* database.query(
                      'test.archiveOrg',
                      (db) =>
                        db`UPDATE "npm_organizations" SET "status" = ${'archived'} WHERE "id" = ${organization.id}`,
                    );
                    return yield* database.query(operation, run);
                  })
                : database.query(operation, run),
          }),
          Effect.flip,
        );
      }),
    );
    expect(error).toMatchObject({ status: 403, code: 'E_ORGANIZATION_ARCHIVED' });
    const versionRow = await testEnv.DB.prepare(
      'SELECT version FROM npm_package_versions WHERE package_name = ?',
    )
      .bind(packageName)
      .first();
    expect(versionRow).toBeNull();
  });

  it('re-enforces admin-only public creation if a private package is purged before activation commits', async () => {
    const packageName = `purge-race-${crypto.randomUUID()}`;
    const initialDoc = publishDocument(packageName, '1.0.0');
    initialDoc.access = 'restricted';
    const initialPublish = await expectValidatedPublishDocument(packageName, initialDoc);
    expect((await activateOutcome(testEnv, { publish: initialPublish, tokenId: null })).ok).toBe(
      true,
    );

    const nextPublish = await expectValidatedPublish(packageName, '2.0.0');
    expect(nextPublish.visibility).toBe('public');
    const memberToken = {
      id: 'tok-member-race',
      name: 'member',
      kind: 'automation' as const,
      readonly: 0,
      canRead: 1,
      canPublish: 1,
      cidrWhitelistJson: '[]',
      ownerUserId: 'usr-member',
      ownerRole: 'member' as const,
      lastUsedAt: null,
    };

    let purged = false;
    const error = await runRegistry(
      testEnv,
      Effect.gen(function* () {
        const database = yield* Database;
        return yield* activatePublish({
          publish: nextPublish,
          tokenId: null,
          requestedBy: memberToken,
        }).pipe(
          Effect.provideService(Database, {
            ...database,
            query: (operation, run) =>
              operation === 'publishAttempts.uploaded' && !purged
                ? database.query(operation, run).pipe(
                    Effect.tap(() => {
                      purged = true;
                      return database.query(
                        'test.purgePackage',
                        (db) => db`DELETE FROM "npm_packages" WHERE "name" = ${packageName}`,
                      );
                    }),
                  )
                : database.query(operation, run),
          }),
          Effect.flip,
        );
      }),
    );
    expect(error).toMatchObject({
      status: 403,
      reason: PUBLIC_PACKAGE_ADMIN_ONLY,
    });
    const recreated = await testEnv.DB.prepare('SELECT name FROM npm_packages WHERE name = ?')
      .bind(packageName)
      .first();
    expect(recreated).toBeNull();
  });
});

function validateForPkgA(document: PublishDocument) {
  return validateOutcome({
    routePackageName: 'pkg-a',
    document,
    maxPublishBytes: 4096,
    maxReadmeBytes: 1024,
  });
}

function publishDocument(packageName: string, version: string): PublishSpecDocument {
  const tarball = packageArchive(packageName, version);
  const attachmentName = `${packageName.split('/').at(-1)}-${version}.tgz`;
  return {
    _id: packageName,
    name: packageName,
    description: 'fixture package',
    'dist-tags': {
      latest: version,
    },
    versions: {
      [version]: {
        name: packageName,
        version,
        description: 'fixture version',
        homepage: 'https://example.test/pkg',
        dist: {
          tarball: `https://registry.example/${encodeURIComponent(packageName)}/-/${attachmentName}`,
        },
      },
    },
    _attachments: {
      [attachmentName]: {
        content_type: 'application/octet-stream',
        data: bytesToBase64(tarball),
        length: tarball.byteLength,
      },
    },
    readme: '# fixture',
    readmeFilename: 'README.md',
  };
}

async function expectValidatedPublish(packageName: string, version: string) {
  return expectValidatedPublishDocument(packageName, publishDocument(packageName, version));
}

async function expectValidatedPublishDocument(packageName: string, document: PublishDocument) {
  const result = await validateOutcome({
    routePackageName: packageName,
    document,
    maxPublishBytes: 4096,
    maxReadmeBytes: 1024,
  });
  if (!result.ok) {
    throw new Error(result.reason);
  }

  return result.value;
}

async function expectPackageVisibility(packageName: string, visibility: 'public' | 'private') {
  const db = createDb(testEnv);
  const packageRow = await runSql(
    Sql.first(
      { visibility: packages.fields.visibility },
      db`SELECT "npm_packages"."visibility"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${packageName} LIMIT ${1}`,
    ),
  );
  expect(packageRow).toEqual({ visibility });
}

async function seedOrganization(
  options: {
    id?: string;
    slug?: string;
    displayName?: string;
    description?: string | null;
    status?: 'active' | 'archived';
  } = {},
) {
  const slug = options.slug ?? `org${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const organization = {
    id: options.id ?? `org_${crypto.randomUUID().replaceAll('-', '').slice(0, 21)}`,
    slug,
    scope: `@${slug}`,
    displayName: options.displayName ?? slug,
    description: options.description ?? null,
    status: options.status ?? 'active',
  };
  await runSql(
    createDb(testEnv)`INSERT INTO "npm_organizations" ${createDb(testEnv).insert(organization)}`,
  );

  return organization;
}

/**
 * Underlying native D1 prepared statement for each wrapped test statement, so `db.batch(...)`
 * always receives native instances.
 */
const unwrappedStatements = new WeakMap<D1PreparedStatement, D1PreparedStatement>();

/**
 * Returns the native D1 prepared statement underneath a test wrapper.
 */
function unwrapStatement(statement: D1PreparedStatement): D1PreparedStatement {
  return unwrappedStatements.get(statement) ?? statement;
}

/**
 * Wraps an R2 bucket with a pre-put hook while forwarding all other methods.
 */
function wrapBucketPut(bucket: R2Bucket, beforePut: (key: string) => void): R2Bucket {
  function putObject(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    options?: R2PutOptions & { onlyIf: R2Conditional | Headers },
  ): Promise<R2Object | null>;
  function putObject(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    options?: R2PutOptions,
  ): Promise<R2Object>;
  function putObject(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    options?: R2PutOptions,
  ): Promise<R2Object | null> {
    beforePut(key);
    return options === undefined ? bucket.put(key, value) : bucket.put(key, value, options);
  }

  return {
    head: (key) => bucket.head(key),
    get: bucket.get.bind(bucket),
    put: putObject,
    createMultipartUpload: (key, options) => bucket.createMultipartUpload(key, options),
    resumeMultipartUpload: (key, uploadId) => bucket.resumeMultipartUpload(key, uploadId),
    delete: (keys) => bucket.delete(keys),
    list: (options) => bucket.list(options),
  };
}

/**
 * Wraps a D1 database with custom `prepare` and/or `batch` behavior while preserving native
 * statement identity in `batch`.
 */
function wrapD1Database(
  db: D1Database,
  overrides: {
    prepare?: (query: string) => D1PreparedStatement;
    batch?: D1Database['batch'];
  },
): D1Database {
  const base: { [K in keyof D1Database]: D1Database[K] } = db;
  return {
    ...base,
    prepare: overrides.prepare ?? ((query) => db.prepare(query)),
    batch:
      overrides.batch ??
      ((statements) => db.batch(statements.map((statement) => unwrapStatement(statement)))),
    exec: (query) => db.exec(query),
    withSession: (constraintOrBookmark) => db.withSession(constraintOrBookmark),
  };
}

/**
 * Wraps a D1 prepared statement to run an action before execution and/or track SQL text across
 * `bind(...)` calls.
 */
function wrapD1Statement(
  statement: D1PreparedStatement,
  options: {
    beforeExecute?: () => Promise<void>;
    query?: string;
    statementText?: WeakMap<D1PreparedStatement, string>;
  },
): D1PreparedStatement {
  const { beforeExecute, query, statementText } = options;
  const native = unwrapStatement(statement);
  const first: D1PreparedStatement['first'] = async <T = unknown>(colName?: string) => {
    if (beforeExecute !== undefined) {
      await beforeExecute();
    }

    return colName === undefined ? statement.first<T>() : statement.first<T>(colName);
  };
  const run: D1PreparedStatement['run'] = async <T = unknown>() => {
    if (beforeExecute !== undefined) {
      await beforeExecute();
    }

    return statement.run<T>();
  };
  const all: D1PreparedStatement['all'] = async <T = unknown>() => {
    if (beforeExecute !== undefined) {
      await beforeExecute();
    }

    return statement.all<T>();
  };
  async function raw<T = Array<unknown>>(rawOptions: {
    columnNames: true;
  }): Promise<[Array<string>, ...Array<T>]>;
  async function raw<T = Array<unknown>>(rawOptions?: { columnNames?: false }): Promise<Array<T>>;
  async function raw<T = Array<unknown>>(rawOptions?: {
    columnNames?: boolean;
  }): Promise<Array<T> | [Array<string>, ...Array<T>]> {
    if (beforeExecute !== undefined) {
      await beforeExecute();
    }

    if (rawOptions?.columnNames === true) {
      return statement.raw<T>({ columnNames: true });
    }

    return statement.raw<T>({ columnNames: false });
  }

  const wrapped: D1PreparedStatement = {
    bind: (...values) => wrapD1Statement(statement.bind(...values), options),
    first,
    run,
    all,
    raw,
  };
  unwrappedStatements.set(wrapped, native);
  if (query !== undefined && statementText !== undefined) {
    statementText.set(statement, query);
    statementText.set(native, query);
    statementText.set(wrapped, query);
  }

  return wrapped;
}

function createDbThatFailsOnBatch(db: D1Database, pattern: RegExp): D1Database {
  const statementText = new WeakMap<D1PreparedStatement, string>();
  return wrapD1Database(db, {
    prepare: (query) => wrapD1Statement(db.prepare(query), { query, statementText }),
    batch: (statements) => {
      const text = statementBatchText(statements, statementText);
      if (pattern.test(text)) {
        return Promise.reject(new Error('forced activation batch failure'));
      }

      return db.batch(statements.map((statement) => unwrapStatement(statement)));
    },
  });
}

function createDbThatFailsOnPreparedStatement(db: D1Database, pattern: RegExp): D1Database {
  return wrapD1Database(db, {
    prepare: (query) => {
      const statement = db.prepare(query);
      return pattern.test(query) ? failingPreparedStatement(statement) : statement;
    },
  });
}

function insertDuplicateVersionOnVersionInsert(
  db: D1Database,
  packageName: string,
  version: string,
): D1Database {
  let inserted = false;
  const statementText = new WeakMap<D1PreparedStatement, string>();
  const insertDuplicate = async () => {
    if (inserted) {
      return;
    }

    inserted = true;
    const manifest = JSON.stringify({ name: packageName, version });
    await db
      .prepare(
        `
        INSERT INTO npm_package_versions (
          package_name,
          version,
          status,
          manifest_json,
          abbreviated_manifest_json,
          created_at,
          activated_at
        )
        VALUES (?, ?, 'active', ?, ?, 123, 123)
        `,
      )
      .bind(packageName, version, manifest, manifest)
      .run();
  };

  return wrapD1Database(db, {
    prepare: (query) => {
      const statement = db.prepare(query);
      return query.toLowerCase().includes('insert into "npm_package_versions"')
        ? wrapD1Statement(statement, { beforeExecute: insertDuplicate, query, statementText })
        : wrapD1Statement(statement, { query, statementText });
    },
    batch: async (statements) => {
      if (
        statementBatchText(statements, statementText)
          .toLowerCase()
          .includes('insert into "npm_package_versions"')
      ) {
        await insertDuplicate();
      }

      return db.batch(statements.map((statement) => unwrapStatement(statement)));
    },
  });
}

function insertPackageBeforePackageInsert(db: D1Database, packageName: string): D1Database {
  let inserted = false;
  const statementText = new WeakMap<D1PreparedStatement, string>();
  const insertPackage = async () => {
    if (inserted) {
      return;
    }

    inserted = true;
    await db
      .prepare(
        `
        INSERT INTO npm_packages (
          name,
          normalized_name,
          scope,
          visibility
        )
        VALUES (?, ?, ?, 'public')
        `,
      )
      .bind(
        packageName,
        packageName.toLowerCase(),
        packageName.startsWith('@') ? packageName.split('/')[0] : null,
      )
      .run();
  };

  return wrapD1Database(db, {
    prepare: (query) => {
      const statement = db.prepare(query);
      return query.toLowerCase().includes('insert into "npm_packages"')
        ? wrapD1Statement(statement, { beforeExecute: insertPackage, query, statementText })
        : wrapD1Statement(statement, { query, statementText });
    },
    batch: async (statements) => {
      if (
        statementBatchText(statements, statementText)
          .toLowerCase()
          .includes('insert into "npm_packages"')
      ) {
        await insertPackage();
      }

      return db.batch(statements.map((statement) => unwrapStatement(statement)));
    },
  });
}

function archiveOrganizationBeforeLateStatusCheck(
  db: D1Database,
  organizationId: string,
): D1Database {
  let organizationReadCount = 0;
  let archived = false;
  const archiveOrganization = async () => {
    if (archived) {
      return;
    }

    archived = true;
    await db
      .prepare('UPDATE npm_organizations SET status = ? WHERE id = ?')
      .bind('archived', organizationId)
      .run();
  };

  return wrapD1Database(db, {
    prepare: (query) => {
      const statement = db.prepare(query);
      if (!query.toLowerCase().includes('from "npm_organizations"')) {
        return statement;
      }

      organizationReadCount += 1;
      return organizationReadCount >= 2
        ? wrapD1Statement(statement, { beforeExecute: archiveOrganization })
        : statement;
    },
  });
}

function statementBatchText(
  statements: Array<D1PreparedStatement>,
  statementText: WeakMap<D1PreparedStatement, string>,
): string {
  return statements.map((statement) => statementText.get(statement) ?? '').join('\n');
}

function failingPreparedStatement(statement: D1PreparedStatement): D1PreparedStatement {
  return wrapD1Statement(statement, {
    beforeExecute: () => Promise.reject(new Error('forced prepared statement failure')),
  });
}

function expectRecord(value: unknown): JsonRecord {
  expect(isJsonRecord(value)).toBe(true);
  if (!isJsonRecord(value)) {
    throw new Error('Expected JSON record');
  }

  return value;
}

async function npmStyleTarball(files: Record<string, string>): Promise<Uint8Array> {
  const blocks: Array<Uint8Array> = [];
  for (const [path, content] of Object.entries(files)) {
    const bytes = new TextEncoder().encode(content);
    blocks.push(tarHeader(path, bytes.byteLength), padTarBlock(bytes));
  }

  blocks.push(new Uint8Array(1024));

  const tarBytes = concatBytes(blocks);
  const stream = new Blob([tarBytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function tarHeader(path: string, size: number): Uint8Array {
  const header = new Uint8Array(512);
  writeTarString(header, 0, 100, path);
  writeTarString(header, 100, 8, '0000644');
  writeTarString(header, 108, 8, '0000000');
  writeTarString(header, 116, 8, '0000000');
  writeTarString(header, 124, 12, size.toString(8).padStart(11, '0'));
  writeTarString(header, 136, 12, '00000000000');
  header.fill(32, 148, 156);
  header[156] = '0'.charCodeAt(0);
  writeTarString(header, 257, 6, 'ustar');
  writeTarString(header, 263, 2, '00');

  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  writeTarString(header, 148, 8, checksum.toString(8).padStart(6, '0'));
  header[154] = 0;
  header[155] = 32;
  return header;
}

function writeTarString(header: Uint8Array, offset: number, length: number, value: string): void {
  header.set(new TextEncoder().encode(value).subarray(0, length), offset);
}

function padTarBlock(bytes: Uint8Array): Uint8Array {
  const padded = new Uint8Array(Math.ceil(bytes.byteLength / 512) * 512);
  padded.set(bytes);
  return padded;
}

function concatBytes(chunks: Array<Uint8Array>): Uint8Array {
  const output = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return output;
}

function bytesToBase64(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''));
}

it('only the first activation gets an implicit latest', async () => {
  const packageName = 'race-' + crypto.randomUUID();
  const stablePublish = await expectValidatedPublish(packageName, '1.0.0');
  const doc = publishDocument(packageName, '2.0.0-beta.0');
  doc['dist-tags'] = { beta: '2.0.0-beta.0' };
  const betaPublish = await expectValidatedPublishDocument(packageName, doc);
  expect(betaPublish.distTags).toEqual({ beta: '2.0.0-beta.0' });
  let raceOutcome: Awaited<ReturnType<typeof activateOutcome>> | undefined;
  const exit = await runRegistry(
    testEnv,
    Effect.gen(function* () {
      const database = yield* Database;
      // Both publishes read "no package"; the stable one commits its activation batch first.
      const racing = Database.of({
        ...database,
        query: (operation, run) =>
          operation === 'publish.activate' && raceOutcome === undefined
            ? Effect.promise(async () => {
                raceOutcome = await activateOutcome(testEnv, {
                  publish: stablePublish,
                  tokenId: null,
                });
              }).pipe(Effect.andThen(database.query(operation, run)))
            : database.query(operation, run),
      });
      return yield* Effect.exit(
        activatePublish({ publish: betaPublish, tokenId: null, actor: 'race-actor' }).pipe(
          Effect.provideService(Database, racing),
        ),
      );
    }),
  );
  expect(raceOutcome?.ok).toBe(true);
  expect(Exit.isSuccess(exit)).toBe(true);

  const metadata = await runRegistry(testEnv, getPackageMetadata(packageName, 'full'));
  const tags = expectRecord(metadata?.body)['dist-tags'];
  const revisions = await testEnv.DB.prepare(
    'SELECT metadata_rev FROM npm_package_changes WHERE package_name=? ORDER BY seq',
  )
    .bind(packageName)
    .all<{ metadata_rev: string }>();
  const indexes = revisions.results.map((row) => row.metadata_rev.split('-')[0]);
  expect(indexes).toEqual(['1', '2']);
  expect(tags).toEqual({ latest: '1.0.0', beta: '2.0.0-beta.0' });
});

it('serial control retains stable latest', async () => {
  const name = 'serial-' + crypto.randomUUID();
  const stable = await expectValidatedPublish(name, '1.0.0');
  const doc = publishDocument(name, '2.0.0-beta.0');
  doc['dist-tags'] = { beta: '2.0.0-beta.0' };
  const beta = await expectValidatedPublishDocument(name, doc);
  expect((await activateOutcome(testEnv, { publish: stable, tokenId: null })).ok).toBe(true);
  expect((await activateOutcome(testEnv, { publish: beta, tokenId: null })).ok).toBe(true);
  const metadata = await runRegistry(testEnv, getPackageMetadata(name, 'full'));
  const tags = expectRecord(metadata?.body)['dist-tags'];
  expect(tags).toEqual({ latest: '1.0.0', beta: '2.0.0-beta.0' });
});

it('active publish recovers staged objects after a deletion outage', async () => {
  const name = 'leftover-' + crypto.randomUUID();
  const publish = await expectValidatedPublish(name, '1.0.0');
  const bucket: R2Bucket = {
    ...wrapBucketPut(testEnv.BUCKET, () => undefined),
    delete: () => Promise.reject(new Error('test cleanup outage')),
  };
  const result = await activateOutcome({ ...testEnv, BUCKET: bucket }, { publish, tokenId: null });
  if (!result.ok) {
    throw new Error(result.reason);
  }

  const key = stageTarballKey(publish, result.attemptId);
  expect(await testEnv.BUCKET.head(key)).not.toBeNull();
  const now = Math.floor(Date.now() / 1000);
  await runRegistry(testEnv, runNpmCleanup(now));
  expect(await testEnv.BUCKET.head(key)).not.toBeNull();
  await runRegistry(testEnv, runNpmCleanup(now + 2 * 86_400));
  const leftover = await testEnv.BUCKET.head(key);
  expect(await testEnv.BUCKET.head(result.tarballKey)).not.toBeNull();
  expect(leftover).toBeNull();
});
