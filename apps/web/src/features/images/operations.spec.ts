import type { Env } from '@/server/env.server.ts';
import type { WebServices } from '@/server/runtime/layer.server.ts';
import type { CookieJar, RecordedHeaders } from '@/server/runtime/request.server.ts';
import type { HandlerError } from '@/server/runtime/thrown.server.ts';
import type { RegistryManagementFixture } from '@/test/test-utils.ts';
import type { Effect } from 'effect';

import { runWithLayer, testLayer } from '@/test/runtime.ts';
import { createRegistryManagementFixture, seedRegistryUser } from '@/test/test-utils.ts';
import { Ids } from '@tarlane/crypto';
import * as schema from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { Layer } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import {
  deleteDockerManifestHandler,
  deleteDockerTagHandler,
  dockerTotalsHandler,
  getDockerImageDetailHandler,
  listDockerImagesHandler,
  searchDockerImagesHandler,
  setDockerRepositoryVisibilityHandler,
} from './operations.server.ts';

type ServerFunctionMocks = {
  env: Partial<Env>;
  user: {
    id: string;
    email: string;
    displayName: string | null;
    role: 'admin' | 'member';
  };
};

/**
 * Mutable test state read by the call helpers.
 */
const serverFunctionMocks: ServerFunctionMocks = {
  env: { DOCKER_ENABLE_DELETE: 'false' },
  user: {
    id: 'operator-a',
    email: 'operator@example.com',
    displayName: null,
    role: 'admin',
  },
};

/**
 * Seeds a member holding the given grants and signs in as them.
 */
async function actAsMember(
  fixture: RegistryManagementFixture,
  grants: ReadonlyArray<{
    readonly repositoryName?: string;
    readonly namespace?: string;
    readonly role: 'maintainer' | 'owner';
  }>,
) {
  await seedRegistryUser(fixture.db, { id: 'member-a', email: 'member@example.com' });
  await runSql(fixture.db`UPDATE "users" SET "role" = ${'member'}
WHERE "users"."id" = ${'member-a'}`);

  if (grants.some((grant) => grant.repositoryName === 'team/web')) {
    await runSql(
      fixture.db`INSERT INTO "docker_repositories" ${fixture.db.insert({
        name: 'team/web',
        normalizedName: 'team/web',
        namespace: 'team',
        createdAt: 100,
        updatedAt: 100,
      })}`,
    );
  }

  if (grants.length > 0) {
    await runSql(
      fixture.db`INSERT INTO "docker_repository_grants" ${fixture.db.insert(
        Sql.nonEmpty(
          grants.map((grant, index) => ({
            id: `dgr_${index}`,
            userId: 'member-a',
            repositoryName: grant.repositoryName ?? null,
            namespace: grant.namespace ?? null,
            role: grant.role,
            createdAt: 100,
          })),
        ),
      )}`,
    );
  }

  serverFunctionMocks.user = {
    id: 'member-a',
    email: 'member@example.com',
    displayName: null,
    role: 'member',
  };
}

describe('docker image functions', () => {
  let fixture: RegistryManagementFixture;

  /**
   * Runs a handler as the current test user against the fixture database.
   *
   * Ids are random: the deterministic test ids restart for every run, so two audit rows in one spec
   * would collide.
   */
  const run = <A>(
    effect: Effect.Effect<A, HandlerError, WebServices | CookieJar | RecordedHeaders>,
  ) =>
    runWithLayer(
      effect,
      Layer.merge(
        testLayer({
          db: fixture.db,
          user: serverFunctionMocks.user,
          env: serverFunctionMocks.env,
        }),
        Ids.layer,
      ),
    );
  const listDockerImages = () => run(listDockerImagesHandler());
  const getDockerImageDetail = (input: { data: unknown }) =>
    run(getDockerImageDetailHandler(input.data));
  const deleteDockerTag = (input: { data: unknown }) => run(deleteDockerTagHandler(input.data));
  const deleteDockerManifest = (input: { data: unknown }) =>
    run(deleteDockerManifestHandler(input.data));
  const setDockerRepositoryVisibility = (input: { data: unknown }) =>
    run(setDockerRepositoryVisibilityHandler(input.data));

  beforeEach(() => {
    fixture = createRegistryManagementFixture();
    serverFunctionMocks.env = { DOCKER_ENABLE_DELETE: 'false' };
  });

  afterEach(() => {
    fixture.close();
    serverFunctionMocks.user = {
      id: 'operator-a',
      email: 'operator@example.com',
      displayName: null,
      role: 'admin',
    };
  });

  it('lists Docker repositories with tag, manifest, and blob counts', async () => {
    await seedDockerImage(fixture);

    await expect(listDockerImages()).resolves.toEqual([
      {
        name: 'team/api',
        namespace: 'team',
        visibility: 'private',
        description: 'API image',
        tagCount: 1,
        manifestCount: 1,
        blobCount: 1,
        storageBytes: 64,
        lastPushedAt: 206,
        lastPulledAt: null,
        updatedAt: 200,
      },
    ]);
  });

  it('loads independent repository totals in one query and counts shared blobs once globally', async () => {
    await seedDockerImage(fixture);
    await runSql(
      fixture.db`INSERT INTO "docker_repositories" ${fixture.db.insert({
        name: 'team/web',
        normalizedName: 'team/web',
        namespace: 'team',
        createdAt: 100,
        updatedAt: 100,
      })}`,
    );
    const [link] = await runSql(
      Sql.readRows(
        schema.dockerRepositoryBlobs,
        fixture.db`SELECT *
FROM "docker_repository_blobs"`,
      ),
    );
    if (!link) {
      throw new TypeError('Expected a seeded repository blob');
    }

    await runSql(
      fixture.db`INSERT INTO "docker_repository_blobs" ${fixture.db.insert({ ...link, repositoryName: 'team/web' })}`,
    );
    fixture.sqlStatements.length = 0;
    const rows = await listDockerImages();
    expect(fixture.sqlStatements).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: 'team/api',
      tagCount: 1,
      storageBytes: 64,
      lastPushedAt: 206,
    });
    expect(rows[1]).toMatchObject({
      name: 'team/web',
      tagCount: 0,
      storageBytes: 64,
      lastPushedAt: null,
    });
    expect(await run(dockerTotalsHandler())).toEqual({
      repositories: 2,
      tags: 1,
      storageBytes: 64,
    });
  });

  it('searches and pages repositories using timestamp and name together', async () => {
    await seedDockerImage(fixture);
    await runSql(
      fixture.db`INSERT INTO "docker_repositories" ${fixture.db.insert({
        name: 'team/web',
        normalizedName: 'team/web',
        namespace: 'team',
        createdAt: 100,
        updatedAt: 200,
      })}`,
    );
    const page = await run(
      searchDockerImagesHandler({ search: 'TEAM', after: 'team/web', updatedAt: 200 }),
    );
    expect(page.items.map((row) => row.name)).toEqual(['team/api']);
    expect(page.hasMore).toBe(false);
    const empty = await run(searchDockerImagesHandler({ search: '%' }));
    expect(empty.items).toEqual([]);
  });

  it('uses manifest creation as last pushed fallback when push attempts are absent', async () => {
    await seedDockerImage(fixture, { includePushAttempt: false });

    await expect(listDockerImages()).resolves.toEqual([
      expect.objectContaining({
        name: 'team/api',
        lastPushedAt: 201,
      }),
    ]);
  });

  it('returns null for a missing Docker repository detail page', async () => {
    await expect(
      getDockerImageDetail({ data: { repository: 'missing/image' } }),
    ).resolves.toBeNull();
  });

  it('loads Docker repository detail with tags, manifests, and push attempts', async () => {
    await seedDockerImage(fixture);

    const detail = await getDockerImageDetail({ data: { repository: 'team/api' } });
    expect(detail?.tags).toEqual([{ tag: 'latest', digest: manifestDigest, updatedAt: 205 }]);
    expect(detail?.deleteEnabled).toBe(false);
    expect(detail?.manifests).toEqual([
      {
        digest: manifestDigest,
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        size: 128,
        createdAt: 201,
        deletedAt: null,
      },
    ]);
    expect(detail?.pushAttempts).toEqual([
      {
        id: 'push_team_api',
        reference: 'latest',
        status: 'manifest_active',
        startedAt: 199,
        finishedAt: 206,
      },
    ]);
  });

  it('removes tag pointers only when Docker delete is enabled', async () => {
    await seedRegistryUser(fixture.db, serverFunctionMocks.user);
    await seedDockerImage(fixture);

    await expect(
      deleteDockerTag({ data: { repository: 'team/api', tag: 'latest' } }),
    ).rejects.toThrow('Docker delete is disabled.');

    serverFunctionMocks.env = { DOCKER_ENABLE_DELETE: 'true' };
    await deleteDockerTag({ data: { repository: 'team/api', tag: 'latest' } });

    const tags = await runSql(
      Sql.readRows(
        schema.dockerTags,
        fixture.db`SELECT *
FROM "docker_tags"`,
      ),
    );
    expect(tags).toEqual([]);
    const audit = await runSql(
      Sql.rows(
        {
          eventType: schema.auditLogs.fields.eventType,
          artifactReference: schema.auditLogs.fields.artifactReference,
          payloadJson: schema.auditLogs.fields.payloadJson,
        },
        fixture.db`SELECT "audit_logs"."event_type" AS "eventType", "audit_logs"."artifact_reference" AS "artifactReference", "audit_logs"."payload_json" AS "payloadJson"
FROM "audit_logs"`,
      ),
    );
    expect(audit).toEqual([
      {
        eventType: 'docker.tag.delete',
        artifactReference: 'latest',
        payloadJson: JSON.stringify({
          repository: 'team/api',
          tag: 'latest',
          digest: manifestDigest,
        }),
      },
    ]);
  });

  describe('role-based dashboard actions', () => {
    it.each([
      ['repository maintainer', { repositoryName: 'team/api', role: 'maintainer' }],
      ['repository owner', { repositoryName: 'team/api', role: 'owner' }],
      ['namespace maintainer', { namespace: 'team', role: 'maintainer' }],
    ] as const)(
      'lets a %s delete tags and manifests for covered repositories',
      async (_label, grant) => {
        await seedDockerImage(fixture);
        await actAsMember(fixture, [grant]);
        serverFunctionMocks.env = { DOCKER_ENABLE_DELETE: 'true' };

        await expect(
          deleteDockerTag({ data: { repository: 'team/api', tag: 'latest' } }),
        ).resolves.toBeUndefined();
        await expect(
          deleteDockerManifest({ data: { repository: 'team/api', digest: manifestDigest } }),
        ).resolves.toBeUndefined();
      },
    );

    it.each([
      ['another namespace', { namespace: 'other', role: 'owner' }],
      ['another repository', { repositoryName: 'team/web', role: 'owner' }],
    ] as const)(
      'refuses %s from deleting tags or manifests outside their grants',
      async (_label, grant) => {
        await seedDockerImage(fixture);
        await actAsMember(fixture, [grant]);
        serverFunctionMocks.env = { DOCKER_ENABLE_DELETE: 'true' };

        await expect(
          deleteDockerTag({ data: { repository: 'team/api', tag: 'latest' } }),
        ).rejects.toThrow('You need maintainer access to this repository.');
        await expect(
          deleteDockerManifest({ data: { repository: 'team/api', digest: manifestDigest } }),
        ).rejects.toThrow('You need maintainer access to this repository.');
        await expect(
          runSql(
            Sql.readRows(
              schema.dockerTags,
              fixture.db`SELECT *
FROM "docker_tags"`,
            ),
          ),
        ).resolves.toHaveLength(1);
      },
    );

    it('still requires Docker delete to be enabled for maintainers', async () => {
      await seedDockerImage(fixture);
      await actAsMember(fixture, [{ repositoryName: 'team/api', role: 'maintainer' }]);

      await expect(
        deleteDockerTag({ data: { repository: 'team/api', tag: 'latest' } }),
      ).rejects.toThrow('Docker delete is disabled.');
    });

    it('keeps public visibility admin-only while maintainers and owners may make a repository private', async () => {
      await seedRegistryUser(fixture.db, serverFunctionMocks.user);
      await seedDockerImage(fixture);
      await actAsMember(fixture, [{ repositoryName: 'team/api', role: 'maintainer' }]);

      await expect(
        setDockerRepositoryVisibility({ data: { repository: 'team/api', visibility: 'public' } }),
      ).rejects.toThrow('requires an administrator');
      await setDockerRepositoryVisibility({
        data: { repository: 'team/api', visibility: 'private' },
      });

      serverFunctionMocks.user = {
        id: 'operator-a',
        email: 'operator@example.com',
        displayName: null,
        role: 'admin',
      };
      await setDockerRepositoryVisibility({
        data: { repository: 'team/api', visibility: 'public' },
      });
      serverFunctionMocks.user = {
        id: 'member-a',
        email: 'member@example.com',
        displayName: null,
        role: 'member',
      };
      await setDockerRepositoryVisibility({
        data: { repository: 'team/api', visibility: 'private' },
      });
      const repository = await runSql(
        Sql.readFirst(
          schema.dockerRepositories,
          fixture.db`SELECT *
FROM "docker_repositories"`,
        ),
      );
      expect(repository?.visibility).toBe('private');
    });

    it('rejects visibility changes from members without a grant', async () => {
      await seedDockerImage(fixture);
      await actAsMember(fixture, [{ namespace: 'other', role: 'owner' }]);

      await expect(
        setDockerRepositoryVisibility({ data: { repository: 'team/api', visibility: 'private' } }),
      ).rejects.toThrow('You need maintainer access to this repository.');
    });

    it('exposes the effective viewer role on the detail page', async () => {
      await seedDockerImage(fixture);
      expect((await getDockerImageDetail({ data: { repository: 'team/api' } }))?.viewerRole).toBe(
        'admin',
      );

      await actAsMember(fixture, [
        { repositoryName: 'team/api', role: 'maintainer' },
        { namespace: 'team', role: 'owner' },
      ]);
      expect((await getDockerImageDetail({ data: { repository: 'team/api' } }))?.viewerRole).toBe(
        'owner',
      );

      await runSql(fixture.db`DELETE FROM "docker_repository_grants"`);
      expect(
        (await getDockerImageDetail({ data: { repository: 'team/api' } }))?.viewerRole,
      ).toBeNull();
    });
  });

  it('does not audit missing Docker tag deletes', async () => {
    await seedRegistryUser(fixture.db, serverFunctionMocks.user);
    serverFunctionMocks.env = { DOCKER_ENABLE_DELETE: 'true' };

    await expect(
      deleteDockerTag({ data: { repository: 'team/api', tag: 'missing' } }),
    ).rejects.toThrow('Docker tag not found');

    await expect(
      runSql(
        Sql.readRows(
          schema.auditLogs,
          fixture.db`SELECT *
FROM "audit_logs"`,
        ),
      ),
    ).resolves.toEqual([]);
  });

  it('soft-deletes manifests and clears pointing tags when Docker delete is enabled', async () => {
    await seedRegistryUser(fixture.db, serverFunctionMocks.user);
    await seedDockerImage(fixture);
    serverFunctionMocks.env = { DOCKER_ENABLE_DELETE: 'true' };

    await deleteDockerManifest({ data: { repository: 'team/api', digest: manifestDigest } });

    const manifest = await runSql(
      Sql.first(
        { deletedAt: schema.dockerManifests.fields.deletedAt },
        fixture.db`SELECT "docker_manifests"."deleted_at" AS "deletedAt"
FROM "docker_manifests"
WHERE "docker_manifests"."digest" = ${manifestDigest}`,
      ),
    );
    expect(manifest?.deletedAt).toEqual(expect.any(Number));
    await expect(
      runSql(
        Sql.readRows(
          schema.dockerTags,
          fixture.db`SELECT *
FROM "docker_tags"`,
        ),
      ),
    ).resolves.toEqual([]);
    const audit = await runSql(
      Sql.rows(
        {
          eventType: schema.auditLogs.fields.eventType,
          artifactReference: schema.auditLogs.fields.artifactReference,
        },
        fixture.db`SELECT "audit_logs"."event_type" AS "eventType", "audit_logs"."artifact_reference" AS "artifactReference"
FROM "audit_logs"`,
      ),
    );
    expect(audit).toEqual([
      { eventType: 'docker.manifest.delete', artifactReference: manifestDigest },
    ]);
  });

  it('refuses to delete a manifest that a live index names', async () => {
    await seedRegistryUser(fixture.db, serverFunctionMocks.user);
    await seedDockerImage(fixture);
    serverFunctionMocks.env = { DOCKER_ENABLE_DELETE: 'true' };
    const indexDigest = `sha256:${'d'.repeat(64)}`;
    await runSql(
      fixture.db`INSERT INTO "docker_manifests" ${fixture.db.insert({
        repositoryName: 'team/api',
        digest: indexDigest,
        mediaType: 'application/vnd.oci.image.index.v1+json',
        size: 128,
        manifestJson: JSON.stringify({ schemaVersion: 2 }),
        r2Key: 'docker/manifests/team/api/index',
        createdAt: 201,
      })}`,
    );
    await runSql(
      fixture.db`INSERT INTO "docker_manifest_descriptors" ${fixture.db.insert({
        repositoryName: 'team/api',
        manifestDigest: indexDigest,
        targetKind: 'manifest',
        targetDigest: manifestDigest,
        purpose: 'manifest',
      })}`,
    );

    await expect(
      deleteDockerManifest({ data: { repository: 'team/api', digest: manifestDigest } }),
    ).rejects.toThrow('This manifest is part of a multi-platform image. Delete that image first.');
    const readState = () =>
      runSql(
        Sql.first(
          { tag: schema.dockerTags.fields.tag },
          fixture.db`SELECT "docker_tags"."tag" FROM "docker_tags"
INNER JOIN "docker_manifests" ON "docker_manifests"."digest" = "docker_tags"."manifest_digest"
WHERE "docker_manifests"."deleted_at" IS NULL`,
        ),
      );
    await expect(readState()).resolves.toEqual({ tag: 'latest' });

    await deleteDockerManifest({ data: { repository: 'team/api', digest: indexDigest } });
    await deleteDockerManifest({ data: { repository: 'team/api', digest: manifestDigest } });
    await expect(readState()).resolves.toBeUndefined();
  });

  it('deletes an image that a signature names as its subject', async () => {
    await seedRegistryUser(fixture.db, serverFunctionMocks.user);
    await seedDockerImage(fixture);
    serverFunctionMocks.env = { DOCKER_ENABLE_DELETE: 'true' };
    const signatureDigest = `sha256:${'e'.repeat(64)}`;
    await runSql(
      fixture.db`INSERT INTO "docker_manifests" ${fixture.db.insert({
        repositoryName: 'team/api',
        digest: signatureDigest,
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        size: 128,
        manifestJson: JSON.stringify({ schemaVersion: 2 }),
        r2Key: 'docker/manifests/team/api/signature',
        createdAt: 201,
      })}`,
    );
    await runSql(
      fixture.db`INSERT INTO "docker_manifest_descriptors" ${fixture.db.insert({
        repositoryName: 'team/api',
        manifestDigest: signatureDigest,
        targetKind: 'manifest',
        targetDigest: manifestDigest,
        purpose: 'subject',
      })}`,
    );

    await deleteDockerManifest({ data: { repository: 'team/api', digest: manifestDigest } });
    const live = await runSql(
      Sql.rows(
        { digest: schema.dockerManifests.fields.digest },
        fixture.db`SELECT "docker_manifests"."digest" FROM "docker_manifests"
WHERE "docker_manifests"."deleted_at" IS NULL`,
      ),
    );
    expect(live).toEqual([{ digest: signatureDigest }]);
  });

  it('does not audit missing Docker manifest deletes', async () => {
    await seedRegistryUser(fixture.db, serverFunctionMocks.user);
    serverFunctionMocks.env = { DOCKER_ENABLE_DELETE: 'true' };

    await expect(
      deleteDockerManifest({
        data: { repository: 'team/api', digest: `sha256:${'c'.repeat(64)}` },
      }),
    ).rejects.toThrow('Docker manifest not found');

    await expect(
      runSql(
        Sql.readRows(
          schema.auditLogs,
          fixture.db`SELECT *
FROM "audit_logs"`,
        ),
      ),
    ).resolves.toEqual([]);
  });

  it('rejects Docker repository names, tags, and digests outside the Distribution grammar', async () => {
    await seedRegistryUser(fixture.db, serverFunctionMocks.user);
    serverFunctionMocks.env = { DOCKER_ENABLE_DELETE: 'true' };

    await expect(
      deleteDockerManifest({
        data: { repository: 'Team/API', digest: `sha256:${'c'.repeat(64)}` },
      }),
    ).rejects.toThrow('Invalid Docker repository name');
    await expect(
      deleteDockerTag({ data: { repository: 'team/api', tag: 'bad tag' } }),
    ).rejects.toThrow('Invalid Docker tag');
    await expect(
      deleteDockerManifest({ data: { repository: 'team/api', digest: 'sha256:abc' } }),
    ).rejects.toThrow('Invalid Docker manifest digest');
  });

  it('bounds and paginates Docker repository tags and manifests and skips unused tab queries', async () => {
    await seedDockerImage(fixture);
    const extraManifests = Array.from({ length: 105 }, (_, index) => ({
      repositoryName: 'team/api',
      digest: `sha256:${String(index).padStart(64, '0')}`,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      size: 64,
      manifestJson: JSON.stringify({ schemaVersion: 2 }),
      r2Key: `docker/manifests/team/api/${index}`,
      pushAttemptId: null,
      createdAt: 300 + index,
    }));
    const extraTags = Array.from({ length: 105 }, (_, index) => ({
      repositoryName: 'team/api',
      tag: `v-${String(index).padStart(3, '0')}`,
      manifestDigest: `sha256:${String(index).padStart(64, '0')}`,
      createdAt: 300 + index,
      updatedAt: 300 + index,
    }));
    await Promise.all(
      extraManifests.map((row) =>
        runSql(fixture.db`INSERT INTO "docker_manifests" ${fixture.db.insert(row)}`),
      ),
    );
    await Promise.all(
      extraTags.map((row) =>
        runSql(fixture.db`INSERT INTO "docker_tags" ${fixture.db.insert(row)}`),
      ),
    );

    // Default detail caps both tags and manifests at 100 and signals hasMore.
    const firstPage = await getDockerImageDetail({ data: { repository: 'team/api' } });
    expect(firstPage?.tags).toHaveLength(100);
    expect(firstPage?.tagsHasMore).toBe(true);
    expect(firstPage?.manifests).toHaveLength(100);
    expect(firstPage?.manifestsHasMore).toBe(true);

    // Keyset pagination fetches the remaining tags and manifests cleanly.
    const lastTag = firstPage?.tags.at(-1);
    const nextTagsPage = await getDockerImageDetail({
      data: {
        repository: 'team/api',
        tab: 'tags',
        tagsBefore: { updatedAt: lastTag!.updatedAt, tag: lastTag!.tag },
      },
    });
    expect(nextTagsPage?.tags).toHaveLength(6);
    expect(nextTagsPage?.tagsHasMore).toBe(false);
    expect(nextTagsPage?.manifests).toEqual([]);

    const lastManifest = firstPage?.manifests.at(-1);
    const nextManifestsPage = await getDockerImageDetail({
      data: {
        repository: 'team/api',
        tab: 'manifests',
        manifestsBefore: { createdAt: lastManifest!.createdAt, digest: lastManifest!.digest },
      },
    });
    expect(nextManifestsPage?.manifests).toHaveLength(6);
    expect(nextManifestsPage?.manifestsHasMore).toBe(false);
    expect(nextManifestsPage?.tags).toEqual([]);

    // Access tab skips querying tags, manifests, and push attempts completely.
    fixture.sqlStatements.length = 0;
    const accessDetail = await getDockerImageDetail({
      data: { repository: 'team/api', tab: 'access' },
    });
    expect(accessDetail?.tags).toEqual([]);
    expect(accessDetail?.manifests).toEqual([]);
    expect(accessDetail?.pushAttempts).toEqual([]);
    const detailQueries = fixture.sqlStatements.join('\n');
    expect(detailQueries).not.toContain('ORDER BY "docker_tags"');
    expect(detailQueries).not.toContain('ORDER BY "docker_manifests"');
    expect(detailQueries).not.toContain('ORDER BY "docker_push_attempts"');
  });
});

const manifestDigest = `sha256:${'a'.repeat(64)}`;
const blobDigest = `sha256:${'b'.repeat(64)}`;

async function seedDockerImage(
  fixture: RegistryManagementFixture,
  options: { includePushAttempt?: boolean } = {},
): Promise<void> {
  await runSql(
    fixture.db`INSERT INTO "docker_repositories" ${fixture.db.insert({
      name: 'team/api',
      normalizedName: 'team/api',
      namespace: 'team',
      visibility: 'private',
      description: 'API image',
      createdAt: 100,
      updatedAt: 200,
    })}`,
  );
  await runSql(
    fixture.db`INSERT INTO "docker_blobs" ${fixture.db.insert({
      digest: blobDigest,
      size: 64,
      mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip',
      r2Key: 'docker/blobs/team/api/layer',
      createdAt: 150,
    })}`,
  );
  await runSql(
    fixture.db`INSERT INTO "docker_repository_blobs" ${fixture.db.insert({
      repositoryName: 'team/api',
      blobDigest,
      createdAt: 151,
    })}`,
  );
  const includePushAttempt = options.includePushAttempt ?? true;
  if (includePushAttempt) {
    await runSql(
      fixture.db`INSERT INTO "docker_push_attempts" ${fixture.db.insert({
        id: 'push_team_api',
        repositoryName: 'team/api',
        reference: 'latest',
        status: 'manifest_active',
        manifestDigest,
        startedAt: 199,
        finishedAt: 206,
      })}`,
    );
  }

  await runSql(
    fixture.db`INSERT INTO "docker_manifests" ${fixture.db.insert({
      repositoryName: 'team/api',
      digest: manifestDigest,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      size: 128,
      manifestJson: JSON.stringify({ schemaVersion: 2 }),
      r2Key: 'docker/manifests/team/api/latest',
      pushAttemptId: includePushAttempt ? 'push_team_api' : null,
      createdAt: 201,
    })}`,
  );
  await runSql(
    fixture.db`INSERT INTO "docker_tags" ${fixture.db.insert({
      repositoryName: 'team/api',
      tag: 'latest',
      manifestDigest,
      createdAt: 202,
      updatedAt: 205,
    })}`,
  );
}
