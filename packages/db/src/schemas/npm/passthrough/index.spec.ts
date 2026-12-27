import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

import { applySchemaMigrations, db, uniqueName } from '../../../test/test-utils.ts';
import { npmPassthroughSettings, npmUpstreamRegistries } from './index.ts';

describe('npm passthrough schema', () => {
  beforeAll(applySchemaMigrations);

  it('maps passthrough tables to npm-specific table names', () => {
    expect(npmPassthroughSettings.tableName).toBe('npm_passthrough_settings');
    expect(npmUpstreamRegistries.tableName).toBe('npm_upstream_registries');
  });

  it('stores disabled passthrough with npmjs configured by default', async () => {
    const setting = await runSql(
      Sql.first(
        {
          id: npmPassthroughSettings.fields.id,
          enabled: npmPassthroughSettings.fields.enabled,
          minReleaseAgeSeconds: npmPassthroughSettings.fields.minReleaseAgeSeconds,
        },
        db()`SELECT "npm_passthrough_settings"."id", "npm_passthrough_settings"."enabled", "npm_passthrough_settings"."min_release_age_seconds" AS "minReleaseAgeSeconds"
FROM "npm_passthrough_settings"
WHERE "npm_passthrough_settings"."id" = ${'default'}`,
      ),
    );
    const upstreams = await runSql(
      Sql.rows(
        {
          id: npmUpstreamRegistries.fields.id,
          name: npmUpstreamRegistries.fields.name,
          url: npmUpstreamRegistries.fields.url,
          enabled: npmUpstreamRegistries.fields.enabled,
          sortOrder: npmUpstreamRegistries.fields.sortOrder,
          requestTimeoutMs: npmUpstreamRegistries.fields.requestTimeoutMs,
          onError: npmUpstreamRegistries.fields.onError,
        },
        db()`SELECT "npm_upstream_registries"."id",
  "npm_upstream_registries"."name",
  "npm_upstream_registries"."url",
  "npm_upstream_registries"."enabled",
  "npm_upstream_registries"."sort_order" AS "sortOrder",
  "npm_upstream_registries"."request_timeout_ms" AS "requestTimeoutMs",
  "npm_upstream_registries"."on_error" AS "onError"
FROM "npm_upstream_registries"
ORDER BY "npm_upstream_registries"."sort_order"`,
      ),
    );

    expect(setting).toEqual({ id: 'default', enabled: 0, minReleaseAgeSeconds: 0 });
    expect(upstreams).toEqual([
      {
        id: 'npmjs',
        name: 'npmjs',
        url: 'https://registry.npmjs.org/',
        enabled: 1,
        sortOrder: 100,
        requestTimeoutMs: 10_000,
        onError: 'stop',
      },
    ]);
  });

  it('enforces valid upstream registry settings', async () => {
    await expect(
      runSql(db()`UPDATE "npm_passthrough_settings" SET "min_release_age_seconds" = ${-1}
WHERE "npm_passthrough_settings"."id" = ${'default'}`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(db()`UPDATE "npm_passthrough_settings" SET "min_release_age_seconds" = ${31_536_001}
WHERE "npm_passthrough_settings"."id" = ${'default'}`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(
        db()`INSERT INTO "npm_upstream_registries" ${db().insert({
          id: uniqueName('bad-url'),
          name: 'Bad URL',
          url: 'not-a-url',
          sortOrder: 200,
        })}`,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));

    await expect(
      runSql(db()`INSERT INTO "npm_upstream_registries" ("id", "name", "url", "sort_order", "on_error")
VALUES (${uniqueName('bad-error-mode')}, ${'Bad Error Mode'}, ${'https://registry.example.test/'}, ${201}, ${'skip'})`),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
  });
});
