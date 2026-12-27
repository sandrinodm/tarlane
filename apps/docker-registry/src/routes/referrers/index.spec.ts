import { parseManifestPayload } from '@tarlane/oci';
import { Schema } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';

import { ManifestStore } from '../../storage/manifests/index.ts';
import { digestBytes } from '../../storage/objects/blobs.ts';
import { afterD1Statement } from '../../test/d1-spy.ts';
import {
  applyDockerTestMigrations,
  dockerBearerHeader,
  fetchDocker,
  seedDockerCredential,
  testEnv,
} from '../../test/docker-auth.ts';
import { runDocker } from '../../test/run.ts';

type SeedReferrerManifest = {
  artifactType?: string;
  annotations?: Record<string, string>;
  annotationsInR2?: boolean;
  config?: { mediaType: string; digest?: string; size?: number };
};

type ObservedCandidateRow = Schema.Schema.Type<typeof D1CandidateResultSchema>['results'][number];

const ReferrerIndexSchema = Schema.Struct({
  manifests: Schema.Array(
    Schema.Struct({
      digest: Schema.String,
      artifactType: Schema.optional(Schema.String),
      annotations: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    }),
  ),
});

const parseReferrerIndex = Schema.decodeUnknownSync(Schema.fromJsonString(ReferrerIndexSchema));

const D1RowsSchema = Schema.Struct({
  results: Schema.Array(Schema.Unknown),
});

const D1CandidateResultSchema = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      row_id: Schema.optional(Schema.Number),
      response_bytes: Schema.optional(Schema.Number),
      created_at: Schema.optional(Schema.Number),
      digest: Schema.optional(Schema.String),
      artifact_type: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
});

const decodeD1CandidateResult = Schema.decodeUnknownSync(D1CandidateResultSchema);
const decodeD1Rows = Schema.decodeUnknownSync(D1RowsSchema);

async function collectReferrerPages(
  startUrl: string,
  headers: Record<string, string>,
): Promise<{
  seen: Array<string>;
  pages: number;
  textSizes: Array<number>;
  byteSizes: Array<number>;
}> {
  const seen: Array<string> = [];
  const textSizes: Array<number> = [];
  const byteSizes: Array<number> = [];
  let pages = 0;

  const visit = async (url: string): Promise<void> => {
    const response = await fetchDocker(url, { headers });
    expect(response.status).toBe(200);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const text = new TextDecoder().decode(bytes);
    byteSizes.push(bytes.byteLength);
    textSizes.push(text.length);
    const body = parseReferrerIndex(text);
    seen.push(...body.manifests.map((item) => item.digest));
    pages += 1;
    const link = response.headers.get('Link');
    const next = link === null ? null : (/<([^>]+)>; rel="next"/.exec(link)?.[1] ?? null);
    if (next !== null) {
      await visit(next);
    }
  };
  await visit(startUrl);
  return { seen, pages, textSizes, byteSizes };
}

describe('Docker referrers route', () => {
  beforeAll(applyDockerTestMigrations);

  it('returns OCI index-style referrer descriptors for a subject digest', async () => {
    const credential = await seedDockerCredential('referrers-route-reader', {
      scopes: [{ action: 'pull', target: 'team/referrers' }],
    });
    const subject = `sha256:${'a'.repeat(64)}`;
    const referrer = `sha256:${'b'.repeat(64)}`;
    await seedReferrer('team/referrers', subject, referrer, {
      artifactType: 'application/vnd.example.signature',
      annotations: { 'org.example.signer': 'ci' },
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/referrers:pull']);
    const response = await fetchDocker(`/v2/team/referrers/referrers/${subject}`, { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain(
      'application/vnd.oci.image.index.v1+json',
    );
    await expect(response.json()).resolves.toEqual({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: [
        {
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          digest: referrer,
          size: 123,
          artifactType: 'application/vnd.example.signature',
          annotations: { 'org.example.signer': 'ci' },
        },
      ],
    });
  });

  it('falls back to the config media type and filters by artifactType', async () => {
    const credential = await seedDockerCredential('referrers-route-filter', {
      scopes: [{ action: 'pull', target: 'team/referrers-filter' }],
    });
    const subject = `sha256:${'c'.repeat(64)}`;
    const sbom = `sha256:${'d'.repeat(64)}`;
    const signature = `sha256:${'e'.repeat(64)}`;
    await seedReferrer('team/referrers-filter', subject, sbom, {
      config: { mediaType: 'application/vnd.example.sbom', digest: subject, size: 2 },
    });
    await seedReferrer('team/referrers-filter', subject, signature, {
      artifactType: 'application/vnd.example.signature',
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/referrers-filter:pull']);
    const response = await fetchDocker(
      `/v2/team/referrers-filter/referrers/${subject}?artifactType=application/vnd.example.sbom`,
      { headers },
    );
    expect(response.headers.get('OCI-Filters-Applied')).toBe('artifactType');
    const body = await response.json<{
      manifests: Array<{ digest: string; artifactType?: string }>;
    }>();
    expect(body.manifests).toEqual([
      expect.objectContaining({ digest: sbom, artifactType: 'application/vnd.example.sbom' }),
    ]);
  });

  it('reads annotations from R2 when they were too large to store inline', async () => {
    const credential = await seedDockerCredential('referrers-r2-annotations', {
      scopes: [{ action: 'pull', target: 'team/referrers-r2' }],
    });
    const subject = `sha256:${'f'.repeat(64)}`;
    const referrer = `sha256:${'9'.repeat(64)}`;
    const annotations = { 'org.example.blob': 'x'.repeat(600 * 1024) };
    await seedReferrer('team/referrers-r2', subject, referrer, {
      artifactType: 'application/vnd.example.signature',
      annotationsInR2: true,
    });
    await testEnv.BUCKET.put(
      `docker/manifests/team/referrers-r2/${referrer}.json`,
      JSON.stringify({
        schemaVersion: 2,
        artifactType: 'application/vnd.example.signature',
        annotations,
      }),
    );
    const headers = await dockerBearerHeader(credential, ['repository:team/referrers-r2:pull']);
    const response = await fetchDocker(`/v2/team/referrers-r2/referrers/${subject}`, { headers });
    expect(response.status).toBe(200);
    const body = await response.json<{
      manifests: Array<{ annotations?: Record<string, string> }>;
    }>();
    expect(body.manifests[0]?.annotations).toEqual(annotations);
    expect(response.headers.get('Cache-Control')).toBe('private, no-cache');
    expect(response.headers.get('Vary')).toBe('Authorization');

    await testEnv.BUCKET.delete(`docker/manifests/team/referrers-r2/${referrer}.json`);
    const missing = await fetchDocker(`/v2/team/referrers-r2/referrers/${subject}`, { headers });
    expect(missing.status).toBe(200);
    await expect(missing.json()).resolves.toMatchObject({ manifests: [] });
  });

  it('paginates referrers with a Link header, keeping the artifactType filter', async () => {
    const credential = await seedDockerCredential('referrers-paging', {
      scopes: [{ action: 'pull', target: 'team/referrers-paging' }],
    });
    const subject = `sha256:${'1'.repeat(64)}`;
    const referrers = ['2', '3', '4', '5', '6'].map((char) => `sha256:${char.repeat(64)}`);
    await Promise.all(
      referrers.map((referrer, index) =>
        seedReferrer('team/referrers-paging', subject, referrer, {
          artifactType:
            index % 2 === 0 ? 'application/vnd.example.even' : 'application/vnd.example.odd',
        }),
      ),
    );

    // Identical created_at values force the digest tie breaker.
    await testEnv.DB.prepare(
      "UPDATE docker_manifests SET created_at = 100 WHERE repository_name = 'team/referrers-paging'",
    ).run();
    const headers = await dockerBearerHeader(credential, ['repository:team/referrers-paging:pull']);
    const base = `/v2/team/referrers-paging/referrers/${subject}`;
    const { seen, pages } = await collectReferrerPages(`${base}?n=2`, headers);
    expect(seen).toEqual(referrers);
    expect(pages).toBe(3);

    const filtered = await fetchDocker(`${base}?n=2&artifactType=application/vnd.example.even`, {
      headers,
    });
    const link = filtered.headers.get('Link') ?? '';
    expect(filtered.headers.get('OCI-Filters-Applied')).toBe('artifactType');
    expect(link).toContain('artifactType=application%2Fvnd.example.even');
    // The filter runs in the query: the page holds two matching referrers and the
    // cursor follows the last one returned (it used to follow the last row scanned).
    const filteredBody = await filtered.json<{ manifests: Array<{ digest: string }> }>();
    expect(filteredBody.manifests.map((item) => item.digest)).toEqual([referrers[0], referrers[2]]);
    expect(link).toContain(`last=100%3A${encodeURIComponent(referrers[2] ?? '')}`);

    const zero = await fetchDocker(`${base}?n=0`, { headers });
    expect(zero.headers.get('Link')).toBeNull();
    const bad = await fetchDocker(`${base}?last=nope`, { headers });
    expect(bad.status).toBe(400);
    const whole = await fetchDocker(base, { headers });
    expect(whole.headers.get('Link')).toBeNull();
  });

  it('cuts a page at the response byte budget and continues with a Link cursor', async () => {
    const credential = await seedDockerCredential('referrers-budget', {
      scopes: [{ action: 'pull', target: 'team/referrers-budget' }],
    });
    const subject = `sha256:${'1'.repeat(64)}`;
    const referrers = ['2', '3', '4', '5', '6'].map((char) => `sha256:${char.repeat(64)}`);
    await Promise.all(
      referrers.map((referrer, index) =>
        seedReferrer('team/referrers-budget', subject, referrer, {
          artifactType:
            index === 2 ? 'application/vnd.example.other' : 'application/vnd.example.big',
          annotations: { big: 'x'.repeat(450_000) },
        }),
      ),
    );

    await testEnv.DB.prepare(
      "UPDATE docker_manifests SET created_at = 100 WHERE repository_name = 'team/referrers-budget'",
    ).run();
    const headers = await dockerBearerHeader(credential, ['repository:team/referrers-budget:pull']);
    const base = `/v2/team/referrers-budget/referrers/${subject}`;
    const { seen, textSizes: sizes } = await collectReferrerPages(base, headers);

    const filtered = await fetchDocker(`${base}?artifactType=application/vnd.example.other`, {
      headers,
    });
    const filteredBody = await filtered.json<{ manifests: Array<{ digest: string }> }>();

    // Five 450 KB annotation sets never come back in one response, and nothing is skipped.
    expect(seen).toEqual(referrers);
    expect(sizes.length).toBeGreaterThan(1);
    expect(Math.max(...sizes)).toBeLessThan(2.5 * 1024 * 1024);
    expect(filteredBody.manifests.map((item) => item.digest)).toEqual([referrers[2]]);
  });

  it('judges the response byte budget in UTF-8 bytes, not characters', async () => {
    const credential = await seedDockerCredential('referrers-utf8', {
      scopes: [{ action: 'pull', target: 'team/referrers-utf8' }],
    });
    const subject = `sha256:${'7'.repeat(64)}`;
    const referrers = ['8', '9', 'a', 'b', 'c'].map((char) => `sha256:${char.repeat(64)}`);
    // 300,000 characters but 600,000 bytes each: five fit a 2 MiB budget only when counted as characters.
    await Promise.all(
      referrers.map((referrer) =>
        seedReferrer('team/referrers-utf8', subject, referrer, {
          artifactType: 'application/vnd.example.utf8',
          annotations: { text: 'é'.repeat(300_000) },
        }),
      ),
    );

    await testEnv.DB.prepare(
      "UPDATE docker_manifests SET created_at = 100 WHERE repository_name = 'team/referrers-utf8'",
    ).run();
    const headers = await dockerBearerHeader(credential, ['repository:team/referrers-utf8:pull']);
    const { seen, byteSizes: bytes } = await collectReferrerPages(
      `/v2/team/referrers-utf8/referrers/${subject}`,
      headers,
    );
    expect(seen).toEqual(referrers);
    expect(Math.max(...bytes)).toBeLessThanOrEqual(2 * 1024 * 1024 + 64 * 1024);
  });

  it.each(['artifactType', 'config'])(
    'budgets legacy 900 KB %s values before loading them',
    async (field) => {
      const repository = `team/referrers-huge-${field.toLowerCase()}`;
      const credential = await seedDockerCredential(`huge-${field}`, {
        scopes: [{ action: 'pull', target: repository }],
      });
      const subject = `sha256:${'1'.repeat(64)}`;
      const huge = 'x'.repeat(900_000);
      const referrers = ['2', '3', '4', '5'].map((char) => `sha256:${char.repeat(64)}`);
      await Promise.all(
        referrers.map((referrer) =>
          seedReferrer(
            repository,
            subject,
            referrer,
            field === 'artifactType' ? { artifactType: huge } : { config: { mediaType: huge } },
          ),
        ),
      );

      const reads: Array<{ query: string; rows: Array<ObservedCandidateRow> }> = [];
      const observed = afterD1Statement(
        testEnv,
        (query) => query.includes('AS artifact_type') || query.includes('AS response_bytes'),
        (query, result) => {
          reads.push({
            query,
            rows: [...decodeD1CandidateResult(result).results],
          });
        },
      );
      const headers = await dockerBearerHeader(credential, [`repository:${repository}:pull`]);
      const response = await fetchDocker(
        `/v2/${repository}/referrers/${subject}`,
        { headers },
        observed,
      );
      const bytes = new Uint8Array(await response.arrayBuffer());
      const body = parseReferrerIndex(new TextDecoder().decode(bytes));
      expect(response.status).toBe(200);
      expect(response.headers.get('Link')).toContain('rel="next"');
      expect(bytes.byteLength).toBeLessThan(2 * 1024 * 1024);
      expect(body.manifests.length).toBeGreaterThan(0);
      expect(body.manifests.every((row) => row.artifactType === huge)).toBe(true);
      const largeValues = reads
        .flatMap((read) => read.rows)
        .filter((row) => row.artifact_type === huge);
      expect(largeValues).toHaveLength(body.manifests.length);
      const candidates = reads.filter((read) => read.query.includes('AS response_bytes'));
      expect(candidates).toHaveLength(1);
      // Only numbers, plus the CHECK-bounded digest that carries the continuation.
      expect(
        candidates[0]?.rows.every((row) =>
          Object.entries(row).every(([column, value]) =>
            column === 'digest'
              ? /^sha256:[0-9a-f]{64}$/.test(String(value))
              : typeof value === 'number',
          ),
        ),
      ).toBe(true);
    },
  );

  it('fills a thousand-row page with typical signature referrers', async () => {
    const repository = 'org/app';
    const subject = `sha256:${'9'.repeat(64)}`;
    await seedManyReferrers(
      repository,
      subject,
      1001,
      'application/vnd.dev.sigstore.bundle.v0.3+json',
    );
    const credential = await seedDockerCredential('referrers-full-page', {
      scopes: [{ action: 'pull', target: repository }],
    });
    const headers = await dockerBearerHeader(credential, [`repository:${repository}:pull`]);
    const response = await fetchDocker(`/v2/${repository}/referrers/${subject}?n=1000`, {
      headers,
    });
    expect(response.status).toBe(200);
    const body = await response.json<{ manifests: Array<{ digest: string }> }>();
    expect(body.manifests).toHaveLength(1000);
    expect(response.headers.get('Link')).toContain(`last=`);
  });

  it('continues a page after a referrer is deleted between two candidate queries', async () => {
    const repository = 'team/referrers-vanishing';
    const subject = `sha256:${'8'.repeat(64)}`;
    await seedManyReferrers(repository, subject, 70, 'application/vnd.example.signature');
    const credential = await seedDockerCredential('referrers-vanishing', {
      scopes: [{ action: 'pull', target: repository }],
    });
    const headers = await dockerBearerHeader(credential, [`repository:${repository}:pull`]);
    let deleted: string | undefined;
    // A repository cleanup hard-deletes the last row of the first batch before the second batch runs.
    const observed = afterD1Statement(
      testEnv,
      (query) => query.includes('AS response_bytes'),
      async (_query, result) => {
        if (deleted === undefined) {
          const rows = decodeD1CandidateResult(result).results;
          const row = await testEnv.DB.prepare(
            'DELETE FROM docker_manifests WHERE rowid = ? RETURNING digest',
          )
            .bind(rows.at(-1)?.row_id ?? 0)
            .first<{ digest: string }>();
          deleted = row?.digest;
        }
      },
    );
    const response = await fetchDocker(
      `/v2/${repository}/referrers/${subject}?n=1000`,
      { headers },
      observed,
    );
    expect(response.status).toBe(200);
    expect(deleted).toBeDefined();
    const body = await response.json<{ manifests: Array<{ digest: string }> }>();
    expect(body.manifests).toHaveLength(69);
    expect(body.manifests.map((manifest) => manifest.digest)).not.toContain(deleted);
    expect(response.headers.get('Link')).toBeNull();
  });

  it('bounds same-digest republication with a changed Content-Type and continues', async () => {
    const repository = 'team/referrers-reinterpret';
    const subject = `sha256:${'a'.repeat(64)}`;
    const indexType = 'application/vnd.oci.image.index.v1+json';
    const imageType = 'application/vnd.oci.image.manifest.v1+json';
    const credential = await seedDockerCredential('referrers-reinterpret', {
      scopes: [{ action: 'pull', target: repository }],
    });
    const headers = await dockerBearerHeader(credential, [`repository:${repository}:pull`]);
    await testEnv.DB.prepare(
      'INSERT INTO docker_repositories (name, normalized_name) VALUES (?, ?)',
    )
      .bind(repository, repository)
      .run();
    await testEnv.DB.prepare('INSERT INTO docker_blobs (digest, size, r2_key) VALUES (?, 0, ?)')
      .bind(subject, 'docker/blobs/reinterpret/config')
      .run();
    await testEnv.DB.prepare(
      'INSERT INTO docker_repository_blobs (repository_name, blob_digest) VALUES (?, ?)',
    )
      .bind(repository, subject)
      .run();
    const bodies = await Promise.all(
      [0, 1, 2, 3].map(async (index) => {
        const bytes = new TextEncoder().encode(
          JSON.stringify({
            schemaVersion: 2,
            manifests: [],
            layers: [],
            config: { mediaType: 'x'.repeat(900_000), digest: subject, size: 0 },
            subject: { mediaType: imageType, digest: subject, size: index },
          }),
        );
        const digest = await runDocker(testEnv, digestBytes(bytes));
        return { bytes, digest };
      }),
    );

    const put = (mediaType: string, body: (typeof bodies)[number]) =>
      runDocker(
        testEnv,
        ManifestStore.use((store) =>
          store.put({
            repository,
            reference: body.digest,
            digest: body.digest,
            bytes: body.bytes,
            manifest: parseManifestPayload(mediaType, body.bytes),
            tags: [],
            credentialId: null,
            userAgent: null,
          }),
        ),
      );
    await Promise.all(bodies.map((body) => put(indexType, body)));

    const tailDigest = `sha256:${'f'.repeat(64)}`;
    await seedReferrer(repository, subject, tailDigest, { artifactType: 'tail' });
    await testEnv.DB.prepare(
      'UPDATE docker_manifests SET created_at = unixepoch() + 1 WHERE repository_name = ? AND digest = ?',
    )
      .bind(repository, tailDigest)
      .run();
    let changed = false;
    const observed = afterD1Statement(
      testEnv,
      (query) => query.includes('AS response_bytes'),
      async () => {
        if (changed) {
          return;
        }

        changed = true;
        await Promise.all(bodies.map((body) => put(imageType, body)));
      },
    );
    const response = await fetchDocker(
      `/v2/${repository}/referrers/${subject}?n=4`,
      { headers },
      observed,
    );
    const text = await response.text();
    expect(new TextEncoder().encode(text).length).toBeLessThan(2 * 1024 * 1024);
    expect(parseReferrerIndex(text).manifests).toEqual([]);
    const link = response.headers.get('Link');
    expect(link).toContain('rel="next"');
    const next = await fetchDocker(link?.split('>')[0]?.slice(1) ?? '', { headers });
    const tail = await next.json<{
      manifests: Array<{ digest: string; artifactType: string }>;
    }>();
    expect(tail.manifests).toHaveLength(1);
    expect(tail.manifests[0]).toMatchObject({ digest: tailDigest, artifactType: 'tail' });
    expect(next.headers.get('Link')).toBeNull();
  });

  it('skips reused rowids after repository recreation and continues by selected digest', async () => {
    const repository = 'team/referrers-recreated';
    const subject = `sha256:${'7'.repeat(64)}`;
    const artifactType = 'application/vnd.example.signature';
    await seedManyReferrers(repository, subject, 5, artifactType);
    const credential = await seedDockerCredential('referrers-recreated', {
      scopes: [{ action: 'pull', target: repository }],
    });
    const headers = await dockerBearerHeader(credential, [`repository:${repository}:pull`]);
    let replaced = false;
    const observed = afterD1Statement(
      testEnv,
      (query) => query.includes('AS response_bytes'),
      async (_query, result) => {
        if (replaced) {
          return;
        }

        replaced = true;
        const selected = decodeD1CandidateResult(result).results;
        await testEnv.DB.prepare('DELETE FROM docker_repositories WHERE name = ?')
          .bind(repository)
          .run();
        await Promise.all(
          [0, 1, 2, 3].map(async (index) => {
            const replacement = `sha256:${String(index + 10).padStart(64, '0')}`;
            await seedReferrer(repository, `sha256:${'8'.repeat(64)}`, replacement, {
              artifactType: 'application/vnd.example.unrelated',
              annotations: { huge: 'x'.repeat(900_000) },
            });
            await testEnv.DB.prepare(
              'UPDATE docker_manifests SET rowid = ? WHERE repository_name = ? AND digest = ?',
            )
              .bind(selected[index]?.row_id, repository, replacement)
              .run();
          }),
        );

        await seedReferrer(repository, subject, `sha256:${'f'.repeat(64)}`, { artifactType });
      },
    );
    const response = await fetchDocker(
      `/v2/${repository}/referrers/${subject}?n=4&artifactType=${artifactType}`,
      { headers },
      observed,
    );
    expect(response.status).toBe(200);
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(bytes.byteLength).toBeLessThan(2 * 1024 * 1024);
    expect(parseReferrerIndex(new TextDecoder().decode(bytes)).manifests).toEqual([]);
    expect(response.headers.get('OCI-Filters-Applied')).toBe('artifactType');
    const link = response.headers.get('Link');
    expect(link).toContain('rel="next"');
    const next = await fetchDocker(link?.split('>')[0]?.slice(1) ?? '', { headers });
    expect(next.status).toBe(200);
    expect(await next.json()).toMatchObject({
      manifests: [{ digest: `sha256:${'f'.repeat(64)}`, artifactType }],
    });
  });

  it('rechecks the subject and artifact filter when loading selected values', async () => {
    const repository = 'team/referrers-changed';
    const subject = `sha256:${'7'.repeat(64)}`;
    const artifactType = 'application/vnd.example.signature';
    await seedManyReferrers(repository, subject, 3, artifactType);
    const credential = await seedDockerCredential('referrers-changed', {
      scopes: [{ action: 'pull', target: repository }],
    });
    const headers = await dockerBearerHeader(credential, [`repository:${repository}:pull`]);
    const observed = afterD1Statement(
      testEnv,
      (query) => query.includes('AS response_bytes'),
      async () => {
        await testEnv.DB.prepare(
          'UPDATE docker_manifest_descriptors SET target_digest = ? WHERE repository_name = ? AND manifest_digest = ?',
        )
          .bind(`sha256:${'8'.repeat(64)}`, repository, `sha256:${'0'.repeat(64)}`)
          .run();
        await testEnv.DB.prepare(
          "UPDATE docker_manifests SET manifest_json = json_object('artifactType', 'wrong') WHERE repository_name = ? AND digest = ?",
        )
          .bind(repository, `sha256:${'1'.padStart(64, '0')}`)
          .run();
      },
    );
    const response = await fetchDocker(
      `/v2/${repository}/referrers/${subject}?artifactType=${artifactType}`,
      { headers },
      observed,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      manifests: [{ digest: `sha256:${'2'.padStart(64, '0')}`, artifactType }],
    });
  });

  it('skips a referrer that changes between the value and annotation queries and continues after it', async () => {
    const repository = 'team/referrers-annotations-race';
    const subject = `sha256:${'9'.repeat(64)}`;
    const digests = ['1', '2', '3'].map((digit) => `sha256:${digit.repeat(64)}`);
    await Promise.all(
      digests.map((digest, index) =>
        seedReferrer(repository, subject, digest, {
          artifactType: 'application/vnd.example.signature',
          annotations: { 'org.example.index': String(index) },
        }),
      ),
    );

    await testEnv.DB.prepare(
      'UPDATE docker_manifests SET created_at = 1000 WHERE repository_name = ?',
    )
      .bind(repository)
      .run();
    const credential = await seedDockerCredential('referrers-annotations-race', {
      scopes: [{ action: 'pull', target: repository }],
    });
    const headers = await dockerBearerHeader(credential, [`repository:${repository}:pull`]);
    let raced = false;
    // The first referrer is deleted after its values loaded, before its annotations do.
    const observed = afterD1Statement(
      testEnv,
      (query) => query.includes('AS json_length'),
      async () => {
        if (raced) {
          return;
        }

        raced = true;
        await testEnv.DB.prepare(
          'UPDATE docker_manifests SET deleted_at = 1 WHERE repository_name = ? AND digest = ?',
        )
          .bind(repository, digests[0])
          .run();
      },
    );
    const response = await fetchDocker(
      `/v2/${repository}/referrers/${subject}?n=2`,
      { headers },
      observed,
    );

    expect(raced).toBe(true);
    expect(response.status).toBe(200);
    const body = await response.json<{
      manifests: Array<{ digest: string; annotations?: unknown }>;
    }>();
    expect(body.manifests).toEqual([
      expect.objectContaining({ digest: digests[1], annotations: { 'org.example.index': '1' } }),
    ]);
    const link = response.headers.get('Link');
    expect(link).toContain(`last=1000%3A${encodeURIComponent(digests[1] ?? '')}`);
    const next = await fetchDocker(link?.split('>')[0]?.slice(1) ?? '', { headers });
    await expect(next.json()).resolves.toMatchObject({
      manifests: [{ digest: digests[2], annotations: { 'org.example.index': '2' } }],
    });
  });

  it('skips a referrer republished under a new object generation between the value and annotation queries', async () => {
    const repository = 'team/referrers-annotations-generation';
    const subject = `sha256:${'8'.repeat(64)}`;
    const digests = ['4', '5'].map((digit) => `sha256:${digit.repeat(64)}`);
    await Promise.all(
      digests.map((digest, index) =>
        seedReferrer(repository, subject, digest, {
          artifactType: 'application/vnd.example.signature',
          annotations: { 'org.example.index': String(index) },
        }),
      ),
    );

    await testEnv.DB.prepare(
      'UPDATE docker_manifests SET created_at = 1000 WHERE repository_name = ?',
    )
      .bind(repository)
      .run();
    const credential = await seedDockerCredential('referrers-annotations-generation', {
      scopes: [{ action: 'pull', target: repository }],
    });
    const headers = await dockerBearerHeader(credential, [`repository:${repository}:pull`]);
    let raced = false;
    // The same digest is pushed again after the first referrer's values loaded:
    // the row now points at another generation's object.
    const observed = afterD1Statement(
      testEnv,
      (query) => query.includes('AS json_length'),
      async () => {
        if (raced) {
          return;
        }

        raced = true;
        await testEnv.DB.prepare(
          `UPDATE docker_manifests SET r2_key = ? WHERE repository_name = ? AND digest = ?`,
        )
          .bind(
            `docker/manifests/${repository}/${digests[0]}/republished.json`,
            repository,
            digests[0],
          )
          .run();
      },
    );
    const response = await fetchDocker(
      `/v2/${repository}/referrers/${subject}?n=2`,
      { headers },
      observed,
    );

    expect(raced).toBe(true);
    expect(response.status).toBe(200);
    // Annotations load by the generation whose values were read, never another one's.
    await expect(response.json()).resolves.toEqual(
      expect.objectContaining({
        manifests: [
          expect.objectContaining({
            digest: digests[1],
            annotations: { 'org.example.index': '1' },
          }),
        ],
      }),
    );
  });

  it('caps each length-only candidate query even when the client requests a thousand rows', async () => {
    const repository = 'team/referrers-candidate-cap';
    const subject = `sha256:${'1'.repeat(64)}`;
    await Promise.all(
      Array.from({ length: 70 }, (_, index) =>
        seedReferrer(repository, subject, `sha256:${index.toString(16).padStart(64, '0')}`, {}),
      ),
    );

    const credential = await seedDockerCredential('candidate-cap', {
      scopes: [{ action: 'pull', target: repository }],
    });
    const headers = await dockerBearerHeader(credential, [`repository:${repository}:pull`]);
    const lengths: Array<number> = [];
    const observed = afterD1Statement(
      testEnv,
      (query) => query.includes('AS response_bytes'),
      (_query, result) => {
        lengths.push(decodeD1Rows(result).results.length);
      },
    );
    const response = await fetchDocker(
      `/v2/${repository}/referrers/${subject}?n=1000`,
      { headers },
      observed,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Link')).toBeNull();
    expect(lengths).toEqual([64, 6]);
    const body = await response.json<{ manifests: Array<unknown> }>();
    expect(body.manifests).toHaveLength(70);
  });

  it('answers a malformed digest with 400 only for authorized callers', async () => {
    const credential = await seedDockerCredential('referrers-bad-digest', {
      scopes: [{ action: 'pull', target: 'team/referrers-bad' }],
    });
    const headers = await dockerBearerHeader(credential, ['repository:team/referrers-bad:pull']);
    const response = await fetchDocker('/v2/team/referrers-bad/referrers/not-a-digest', {
      headers,
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ errors: [{ code: 'DIGEST_INVALID' }] });

    const anonymous = await fetchDocker('/v2/team/referrers-bad/referrers/not-a-digest');
    expect(anonymous.status).toBe(401);

    const other = await dockerBearerHeader(await seedDockerCredential('referrers-bad-other'), []);
    const denied = await fetchDocker('/v2/team/referrers-bad/referrers/not-a-digest', {
      headers: other,
    });
    expect(denied.status).toBe(403);
  });
});

async function seedReferrer(
  repository: string,
  subject: string,
  referrer: string,
  manifest: SeedReferrerManifest,
) {
  await testEnv.DB.prepare(
    'INSERT OR IGNORE INTO docker_repositories (name, normalized_name) VALUES (?, ?)',
  )
    .bind(repository, repository)
    .run();
  await testEnv.DB.prepare(
    `
      INSERT INTO docker_manifests (repository_name, digest, media_type, size, manifest_json, r2_key)
      VALUES (?, ?, 'application/vnd.oci.image.manifest.v1+json', 123, ?, ?)
    `,
  )
    .bind(
      repository,
      referrer,
      JSON.stringify(manifest),
      `docker/manifests/${repository}/${referrer}.json`,
    )
    .run();
  await testEnv.DB.prepare(
    `
      INSERT INTO docker_manifest_descriptors (
        repository_name,
        manifest_digest,
        target_kind,
        target_digest,
        purpose,
        artifact_type
      )
      VALUES (?, ?, 'manifest', ?, 'subject', 'application/vnd.example.signature')
    `,
  )
    .bind(repository, referrer, subject)
    .run();
}

/**
 * Seeds `count` referrers of one subject in a single statement each for the manifests and their
 * subject descriptors: digests `sha256:<index in hex>`, generation-style object keys and no
 * annotations.
 */
async function seedManyReferrers(
  repository: string,
  subject: string,
  count: number,
  artifactType: string,
) {
  await testEnv.DB.prepare(
    'INSERT OR IGNORE INTO docker_repositories (name, normalized_name) VALUES (?, ?)',
  )
    .bind(repository, repository)
    .run();
  await testEnv.DB.prepare(
    `
      WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?2 - 1)
      INSERT INTO docker_manifests (repository_name, digest, media_type, size, manifest_json, r2_key, created_at)
      SELECT ?1, printf('sha256:%064x', i), 'application/vnd.oci.image.manifest.v1+json', 900,
        json_object('schemaVersion', 2, 'mediaType', 'application/vnd.oci.image.manifest.v1+json',
          'artifactType', ?3, 'subject', json_object('digest', ?4)),
        printf('docker/manifests/%s/sha256:%064x/%08x-0000-4000-8000-000000000000.json', ?1, i, i), 1000
      FROM n
    `,
  )
    .bind(repository, count, artifactType, subject)
    .run();
  await testEnv.DB.prepare(
    `
      INSERT INTO docker_manifest_descriptors
        (repository_name, manifest_digest, target_kind, target_digest, purpose, artifact_type)
      SELECT repository_name, digest, 'manifest', ?, 'subject', ? FROM docker_manifests WHERE repository_name = ?
    `,
  )
    .bind(subject, artifactType, repository)
    .run();
}
