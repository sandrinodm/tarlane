import { describe, expect, it } from '@effect/vitest';
import { auditLogs, packages } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { runSql } from '@tarlane/db/test/client';
import { applyD1Migrations } from 'cloudflare:test';
import { Effect } from 'effect';
import { beforeAll } from 'vitest';

import type { RegistryServices } from '../runtime/layer.ts';

import { parseJsonValue } from '../runtime/json.ts';
import { createDb } from '../test/db.ts';
import { testEnv } from '../test/env.ts';
import { seedRegistryTokenOwner } from '../test/registry-auth.ts';
import { registryTestLayer } from '../test/run.ts';
import {
  getPackageVisibility,
  isPackagePublic,
  resolvePublishVisibility,
  setPackageVisibility,
  validatePublishAccess,
} from './visibility.ts';

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

/**
 * Runs a registry effect against the test bindings.
 */
function run<A, E>(effect: Effect.Effect<A, E, RegistryServices>) {
  return effect.pipe(Effect.provide(registryTestLayer(testEnv)));
}

describe('package visibility helpers', () => {
  it.effect('validates explicit publish access values', () =>
    Effect.gen(function* () {
      expect(yield* validatePublishAccess(undefined)).toBe('private');
      expect(yield* validatePublishAccess(null)).toBe('private');
      expect(yield* validatePublishAccess('public')).toBe('public');
      expect(yield* validatePublishAccess('private')).toBe('private');
      expect(yield* validatePublishAccess('restricted')).toBe('private');
      expect(yield* Effect.flip(validatePublishAccess('internal'))).toMatchObject({
        status: 400,
        error: 'publish_invalid',
        reason: 'package access must be public, private, or restricted',
        code: 'E_PUBLISH_INVALID',
      });
    }),
  );

  it.effect('resolves publish defaults by package scope when access is absent', () =>
    Effect.gen(function* () {
      expect(yield* resolvePublishVisibility('plain-package', undefined)).toBe('public');
      expect(yield* resolvePublishVisibility('@scope/plain-package', undefined)).toBe('private');
      expect(yield* resolvePublishVisibility('plain-package', null)).toBe('public');
      expect(yield* resolvePublishVisibility('@scope/plain-package', null)).toBe('private');
      expect(yield* resolvePublishVisibility('@scope/plain-package', 'public')).toBe('public');
      expect(yield* resolvePublishVisibility('plain-package', 'restricted')).toBe('private');
    }),
  );

  it.effect('reads package visibility and public state', () =>
    Effect.gen(function* () {
      const publicName = uniquePackageName('public-read');
      const privateName = uniquePackageName('private-read');

      yield* Effect.promise(() => seedPackage(publicName, 'public'));
      yield* Effect.promise(() => seedPackage(privateName, 'private'));

      expect(yield* run(getPackageVisibility(publicName))).toBe('public');
      expect(yield* run(getPackageVisibility(privateName))).toBe('private');
      expect(yield* run(getPackageVisibility(uniquePackageName('missing-read')))).toBeNull();
      expect(yield* run(isPackagePublic(publicName))).toBe(true);
      expect(yield* run(isPackagePublic(privateName))).toBe(false);
    }),
  );

  // The update stamps the row from the clock and the case asserts a real timestamp, so it runs
  // on the live clock.
  it.live('updates package visibility and writes an audit event', () =>
    Effect.gen(function* () {
      const packageName = uniquePackageName('visibility-update');
      const tokenId = uniquePackageName('visibility-token');
      const db = createDb(testEnv);

      yield* Effect.promise(() => seedPackage(packageName, 'private', 1));
      yield* Effect.promise(() => seedToken(tokenId));

      yield* run(
        setPackageVisibility({
          packageName,
          visibility: 'public',
          tokenId,
          actor: 'vitest',
          ipAddress: 'ip-address',
          userAgent: 'vitest-agent',
        }),
      );

      const packageRow = yield* Effect.promise(() =>
        runSql(
          Sql.first(
            {
              visibility: packages.fields.visibility,
              updatedAt: packages.fields.updatedAt,
            },
            db`SELECT "npm_packages"."visibility", "npm_packages"."updated_at" AS "updatedAt"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${packageName} LIMIT ${1}`,
          ),
        ),
      );
      const eventRow = yield* Effect.promise(() =>
        runSql(
          Sql.first(
            {
              id: auditLogs.fields.id,
              eventType: auditLogs.fields.eventType,
              packageName: auditLogs.fields.artifactName,
              tokenId: auditLogs.fields.actorTokenId,
              actor: auditLogs.fields.actorLabel,
              ipAddress: auditLogs.fields.ipAddress,
              userAgent: auditLogs.fields.userAgent,
              payloadJson: auditLogs.fields.payloadJson,
            },
            db`SELECT "audit_logs"."id",
  "audit_logs"."event_type" AS "eventType",
  "audit_logs"."artifact_name" AS "packageName",
  "audit_logs"."actor_token_id" AS "tokenId",
  "audit_logs"."actor_label" AS "actor",
  "audit_logs"."ip_address" AS "ipAddress",
  "audit_logs"."user_agent" AS "userAgent",
  "audit_logs"."payload_json" AS "payloadJson"
FROM "audit_logs"
WHERE "audit_logs"."artifact_name" = ${packageName} LIMIT ${1}`,
          ),
        ),
      );

      expect(packageRow).toMatchObject({ visibility: 'public' });
      expect(packageRow?.updatedAt).toBeGreaterThan(1);
      expect(eventRow?.id).toMatch(/^evt_[A-Za-z0-9]{21}$/);
      expect(eventRow).toMatchObject({
        eventType: 'npm.package.visibility.changed',
        packageName,
        tokenId,
        actor: 'vitest',
        ipAddress: 'ip-address',
        userAgent: 'vitest-agent',
      });
      expect(parseJsonValue(eventRow?.payloadJson ?? '{}')).toEqual({ visibility: 'public' });
    }),
  );

  it.effect('rolls back visibility when audit event insertion fails', () =>
    Effect.gen(function* () {
      const packageName = uniquePackageName('visibility-rollback');
      const db = createDb(testEnv);

      yield* Effect.promise(() => seedPackage(packageName, 'private', 1));

      expect(
        yield* Effect.flip(
          run(
            setPackageVisibility({
              packageName,
              visibility: 'public',
              tokenId: uniquePackageName('missing-token'),
            }),
          ),
        ),
      ).toMatchObject({ _tag: 'DatabaseError' });

      const packageRow = yield* Effect.promise(() =>
        runSql(
          Sql.first(
            {
              visibility: packages.fields.visibility,
              updatedAt: packages.fields.updatedAt,
            },
            db`SELECT "npm_packages"."visibility", "npm_packages"."updated_at" AS "updatedAt"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${packageName} LIMIT ${1}`,
          ),
        ),
      );
      const eventRows = yield* Effect.promise(() =>
        runSql(
          Sql.rows(
            { id: auditLogs.fields.id },
            db`SELECT "audit_logs"."id"
FROM "audit_logs"
WHERE "audit_logs"."artifact_name" = ${packageName}`,
          ),
        ),
      );

      expect(packageRow).toEqual({ visibility: 'private', updatedAt: 1 });
      expect(eventRows).toEqual([]);
    }),
  );

  it.effect('returns a not-found failure when updating a missing package', () =>
    Effect.gen(function* () {
      expect(
        yield* Effect.flip(
          run(
            setPackageVisibility({
              packageName: uniquePackageName('missing-update'),
              visibility: 'private',
              tokenId: null,
            }),
          ),
        ),
      ).toMatchObject({
        _tag: 'RegistryError',
        status: 404,
        error: 'not_found',
        reason: 'package not found',
        code: 'E_PACKAGE_NOT_FOUND',
      });
    }),
  );
});

async function seedPackage(packageName: string, visibility: 'public' | 'private', updatedAt = 1) {
  await testEnv.DB.prepare(
    `
      INSERT INTO npm_packages (name, normalized_name, visibility, updated_at)
      VALUES (?, ?, ?, ?)
    `,
  )
    .bind(packageName, packageName, visibility, updatedAt)
    .run();
}

async function seedToken(tokenId: string) {
  const ownerUserId = await seedRegistryTokenOwner(testEnv, tokenId);
  await testEnv.DB.prepare(
    `
      INSERT INTO npm_tokens (id, name, token_prefix, token_hash, token_mask, owner_user_id, kind)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `,
  )
    .bind(
      tokenId,
      tokenId,
      `${tokenId}-prefix`,
      `${tokenId}-hash`,
      `${tokenId}-mask`,
      ownerUserId,
      'automation',
    )
    .run();
}

function uniquePackageName(prefix: string) {
  return `${prefix}-${crypto.randomUUID()}`;
}
