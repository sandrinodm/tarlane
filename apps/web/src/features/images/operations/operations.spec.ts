import type { RegistryManagementFixture } from '@/test/test-utils.ts';

import { runTest, testAdmin } from '@/test/runtime.ts';
import { createRegistryManagementFixture, seedRows } from '@/test/test-utils.ts';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { getDockerOperationsSnapshotHandler } from './operations.server.ts';

describe('docker operations functions', () => {
  let fixture: RegistryManagementFixture;
  const getDockerOperationsSnapshot = (user: typeof testAdmin | null = testAdmin) =>
    runTest(getDockerOperationsSnapshotHandler(), { db: fixture.db, user });

  beforeEach(() => {
    fixture = createRegistryManagementFixture();
  });

  afterEach(() => {
    fixture.close();
  });

  it('lists only expired uploads in statuses that cleanup acts on', async () => {
    await runSql(
      fixture.db`INSERT INTO "docker_repositories" ${fixture.db.insert({
        name: 'team/api',
        normalizedName: 'team/api',
        namespace: 'team',
        visibility: 'private',
        createdAt: 100,
        updatedAt: 200,
      })}`,
    );
    await runSql(
      fixture.db`INSERT INTO "docker_uploads" ${fixture.db.insert(
        Sql.nonEmpty(
          (['started', 'receiving', 'failed', 'committed', 'cancelled'] as const).map((status) => ({
            id: `upload_${status}`,
            repositoryName: 'team/api',
            status,
            r2Key: `docker/uploads/upload_${status}`,
            byteOffset: 0,
            expiresAt: 100,
            createdAt: 120,
            updatedAt: 150,
          })),
        ),
      )}`,
    );

    const snapshot = await getDockerOperationsSnapshot();
    expect(snapshot.uploads.map((upload) => upload.status).toSorted()).toEqual([
      'failed',
      'receiving',
      'started',
    ]);
  });

  it('counts every expired upload, not only the listed ones', async () => {
    await seedRows(fixture.db, 'docker_repositories', [
      { name: 'team/api', normalizedName: 'team/api', namespace: 'team' },
    ]);
    await seedRows(
      fixture.db,
      'docker_uploads',
      Array.from({ length: 30 }, (_, index) => ({
        id: `upload-${index}`,
        repositoryName: 'team/api',
        status: 'started',
        r2Key: `docker/uploads/${index}`,
        expiresAt: 100,
      })),
    );

    const snapshot = await getDockerOperationsSnapshot();
    expect(snapshot.uploads.length).toBeLessThan(30);
    expect(snapshot.storage.cleanupCandidates).toBe(30);
  });

  it('summarizes storage, failed pushes, stale uploads, and cleanup candidates', async () => {
    await seedDockerOperations(fixture);

    await expect(getDockerOperationsSnapshot()).resolves.toEqual({
      storage: {
        blobBytes: 768,
        manifestBytes: 192,
        linkedBlobBytes: 256,
        unreferencedBlobBytes: 512,
        softDeletedManifests: 1,
        cleanupCandidates: 3,
      },
      uploads: [
        {
          id: 'upload_stale',
          repositoryName: 'team/api',
          status: 'receiving',
          byteOffset: 512,
          expiresAt: 100,
          updatedAt: 150,
          expectedDigest: null,
          errorCode: null,
        },
      ],
      failedPushes: [
        {
          id: 'push_failed',
          repositoryName: 'team/api',
          reference: 'latest',
          status: 'failed',
          errorCode: 'MANIFEST_BLOB_UNKNOWN',
          errorMessage: 'missing layer',
          startedAt: 200,
          finishedAt: 205,
        },
      ],
    });
  });

  it('redirects anonymous requests before running any query', async () => {
    await expect(getDockerOperationsSnapshot(null)).rejects.toMatchObject({
      options: { to: '/login' },
    });
    expect(fixture.sqlStatements).toEqual([]);
  });
});

const linkedBlobDigest = `sha256:${'a'.repeat(64)}`;
const unreferencedBlobDigest = `sha256:${'b'.repeat(64)}`;
const activeManifestDigest = `sha256:${'c'.repeat(64)}`;
const deletedManifestDigest = `sha256:${'d'.repeat(64)}`;

async function seedDockerOperations(fixture: RegistryManagementFixture): Promise<void> {
  await runSql(
    fixture.db`INSERT INTO "docker_repositories" ${fixture.db.insert({
      name: 'team/api',
      normalizedName: 'team/api',
      namespace: 'team',
      visibility: 'private',
      createdAt: 100,
      updatedAt: 200,
    })}`,
  );
  await runSql(
    fixture.db.batch(
      [
        {
          digest: linkedBlobDigest,
          size: 256,
          r2Key: 'docker/blobs/linked',
          createdAt: 100,
        },
        {
          digest: unreferencedBlobDigest,
          size: 512,
          r2Key: 'docker/blobs/unreferenced',
          createdAt: 100,
        },
      ].map((record) => fixture.db`INSERT INTO "docker_blobs" ${fixture.db.insert(record)}`),
    ),
  );
  await runSql(
    fixture.db`INSERT INTO "docker_repository_blobs" ${fixture.db.insert({
      repositoryName: 'team/api',
      blobDigest: linkedBlobDigest,
      createdAt: 101,
    })}`,
  );
  await runSql(
    fixture.db.batch(
      [
        {
          repositoryName: 'team/api',
          digest: activeManifestDigest,
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          size: 128,
          manifestJson: JSON.stringify({ schemaVersion: 2 }),
          r2Key: 'docker/manifests/active',
          createdAt: 110,
        },
        {
          repositoryName: 'team/api',
          digest: deletedManifestDigest,
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          size: 64,
          manifestJson: JSON.stringify({ schemaVersion: 2 }),
          r2Key: 'docker/manifests/deleted',
          createdAt: 111,
          deletedAt: 300,
        },
      ].map((record) => fixture.db`INSERT INTO "docker_manifests" ${fixture.db.insert(record)}`),
    ),
  );
  await runSql(
    fixture.db`INSERT INTO "docker_uploads" ${fixture.db.insert({
      id: 'upload_stale',
      repositoryName: 'team/api',
      status: 'receiving',
      r2Key: 'docker/uploads/upload_stale',
      byteOffset: 512,
      expiresAt: 100,
      createdAt: 120,
      updatedAt: 150,
    })}`,
  );
  await runSql(
    fixture.db`INSERT INTO "docker_push_attempts" ${fixture.db.insert({
      id: 'push_failed',
      repositoryName: 'team/api',
      reference: 'latest',
      status: 'failed',
      errorCode: 'MANIFEST_BLOB_UNKNOWN',
      errorMessage: 'missing layer',
      startedAt: 200,
      finishedAt: 205,
    })}`,
  );
}
