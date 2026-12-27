import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import { applySchemaMigrations, db, seedUser, uniqueName } from '../../../test/test-utils.ts';
import { dockerUploads } from './index.ts';

describe('docker uploads schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps to the docker uploads table', () => {
    expect(dockerUploads.tableName).toBe('docker_uploads');
  });

  it('enforces upload status values and tracks offsets', async () => {
    const repositoryName = `team/${uniqueName('upload-repo')}`;
    const user = await seedUser();
    const credentialId = uniqueName('upload-credential');
    await runSql(
      db()`INSERT INTO "docker_repositories" ${db().insert({ name: repositoryName, normalizedName: repositoryName })}`,
    );
    await runSql(
      db()`INSERT INTO "docker_credentials" ${db().insert({
        id: credentialId,
        name: 'Upload credential',
        tokenPrefix: `prefix-${credentialId}`,
        tokenHash: `hash-${credentialId}`,
        tokenMask: `mask-${credentialId}`,
        ownerUserId: user.id,
      })}`,
    );

    const id = uniqueName('upload');
    await runSql(
      db()`INSERT INTO "docker_uploads" ${db().insert({
        id,
        repositoryName,
        credentialId,
        r2Key: `docker/uploads/${repositoryName}/${id}/data`,
        expiresAt: 1_800_000_000,
      })}`,
    );

    const row = await runSql(
      Sql.first(
        {
          status: dockerUploads.fields.status,
          byteOffset: dockerUploads.fields.byteOffset,
          r2PartsJson: dockerUploads.fields.r2PartsJson,
          r2ChunksJson: dockerUploads.fields.r2ChunksJson,
          expiresAt: dockerUploads.fields.expiresAt,
        },
        db()`SELECT "docker_uploads"."status",
  "docker_uploads"."byte_offset" AS "byteOffset",
  "docker_uploads"."r2_parts_json" AS "r2PartsJson",
  "docker_uploads"."r2_chunks_json" AS "r2ChunksJson",
  "docker_uploads"."expires_at" AS "expiresAt"
FROM "docker_uploads"
WHERE "docker_uploads"."id" = ${id}`,
      ),
    );
    expect(row).toEqual({
      status: 'started',
      byteOffset: 0,
      r2PartsJson: '[]',
      r2ChunksJson: '[]',
      expiresAt: 1_800_000_000,
    });

    await runSql(db()`UPDATE "docker_uploads" SET "status" = ${'receiving'}, "byte_offset" = ${10}
WHERE "docker_uploads"."id" = ${id}`);
    await runSql(db()`UPDATE "docker_uploads" SET "status" = ${'committed'}
WHERE "docker_uploads"."id" = ${id}`);
    await runSql(db()`UPDATE "docker_uploads" SET "status" = ${'cancelled'}
WHERE "docker_uploads"."id" = ${id}`);
    await runSql(db()`UPDATE "docker_uploads" SET "status" = ${'failed'}
WHERE "docker_uploads"."id" = ${id}`);

    await expect(
      runSql(db()`INSERT INTO "docker_uploads" ("id", "repository_name", "status", "r2_key", "expires_at")
VALUES (${`${id}-bad-status`}, ${repositoryName}, ${'paused'}, ${`docker/uploads/${repositoryName}/${id}-bad/data`}, ${1_800_000_000})`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });

  it('persists R2 multipart upload state for resumable chunk completion', async () => {
    const repositoryName = `team/${uniqueName('multipart-upload-repo')}`;
    await runSql(
      db()`INSERT INTO "docker_repositories" ${db().insert({ name: repositoryName, normalizedName: repositoryName })}`,
    );

    const id = uniqueName('multipart-upload');
    await runSql(
      db()`INSERT INTO "docker_uploads" ${db().insert({
        id,
        repositoryName,
        status: 'receiving',
        r2Key: `docker/uploads/${repositoryName}/${id}/data`,
        r2MultipartUploadId: `r2-upload-${id}`,
        r2PartsJson: JSON.stringify([{ partNumber: 1, etag: 'etag-1' }]),
        r2ChunksJson: JSON.stringify([{ type: 'multi-part-chunk', uploadId: id, size: 5_242_880 }]),
        stateHash: `state-${id}`,
        minimumChunkBytes: 5_242_880,
        maximumChunkBytes: 5_368_709_120,
        byteOffset: 5_242_880,
        expiresAt: 1_800_000_000,
      })}`,
    );

    const row = await runSql(
      Sql.first(
        {
          r2MultipartUploadId: dockerUploads.fields.r2MultipartUploadId,
          r2PartsJson: dockerUploads.fields.r2PartsJson,
          r2ChunksJson: dockerUploads.fields.r2ChunksJson,
          stateHash: dockerUploads.fields.stateHash,
          minimumChunkBytes: dockerUploads.fields.minimumChunkBytes,
          maximumChunkBytes: dockerUploads.fields.maximumChunkBytes,
          byteOffset: dockerUploads.fields.byteOffset,
        },
        db()`SELECT "docker_uploads"."r2_multipart_upload_id" AS "r2MultipartUploadId",
  "docker_uploads"."r2_parts_json" AS "r2PartsJson",
  "docker_uploads"."r2_chunks_json" AS "r2ChunksJson",
  "docker_uploads"."state_hash" AS "stateHash",
  "docker_uploads"."minimum_chunk_bytes" AS "minimumChunkBytes",
  "docker_uploads"."maximum_chunk_bytes" AS "maximumChunkBytes",
  "docker_uploads"."byte_offset" AS "byteOffset"
FROM "docker_uploads"
WHERE "docker_uploads"."id" = ${id}`,
      ),
    );
    expect(row).toEqual({
      r2MultipartUploadId: `r2-upload-${id}`,
      r2PartsJson: JSON.stringify([{ partNumber: 1, etag: 'etag-1' }]),
      r2ChunksJson: JSON.stringify([{ type: 'multi-part-chunk', uploadId: id, size: 5_242_880 }]),
      stateHash: `state-${id}`,
      minimumChunkBytes: 5_242_880,
      maximumChunkBytes: 5_368_709_120,
      byteOffset: 5_242_880,
    });

    await expect(
      runSql(
        db()`INSERT INTO "docker_uploads" ${db().insert({
          id: `${id}-bad-parts`,
          repositoryName,
          r2Key: `docker/uploads/${repositoryName}/${id}-bad-parts/data`,
          r2PartsJson: 'not-json',
          expiresAt: 1_800_000_000,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });
});
