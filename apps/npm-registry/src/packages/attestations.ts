import type { PackageName } from '@tarlane/npm';

import { attachments, packages } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { ObjectStorage, StorageError } from '@tarlane/storage';
import { Effect } from 'effect';

import { authorizePackageRead } from '../auth/package-read.ts';
import { isJsonRecord, parseJsonRecord } from '../runtime/json.ts';

/**
 * Predicate type reported when a bundle's in-toto statement does not name one: the SLSA provenance
 * type that npm publishes.
 */
const DEFAULT_PREDICATE_TYPE = 'https://slsa.dev/provenance/v1';

/**
 * One attestation as served by `GET /-/npm/v1/attestations/{spec}`.
 */
export type PackageAttestation = {
  /**
   * In-toto predicate type of the attested statement.
   */
  predicateType: string;

  /**
   * The Sigstore bundle published with the version.
   */
  bundle: unknown;
};

/**
 * Loads publisher provenance bundles published with an active version. This is explicit artifact
 * retrieval, not proof of npm-compatible publish attestation verification; the registry does not
 * create a logged publish bundle.
 *
 * Returns null when the version is not active or has no attestations, which the route reports as
 * not found, as npmjs does.
 */
export const getPackageAttestations = Effect.fn('getPackageAttestations')(function* (
  packageName: PackageName,
  version: string,
) {
  const database = yield* Database;
  const rows = yield* database.query('attestations.list', (db) =>
    Sql.rows(
      { r2Key: attachments.fields.r2Key, visibility: packages.fields.visibility },
      db`SELECT "npm_attachments"."r2_key" AS "r2Key", "npm_packages"."visibility"
FROM "npm_attachments"
INNER JOIN "npm_packages" ON "npm_packages"."name" = "npm_attachments"."package_name"
INNER JOIN "npm_package_versions" ON (("npm_package_versions"."package_name" = "npm_attachments"."package_name") AND ("npm_package_versions"."version" = "npm_attachments"."version") AND ("npm_package_versions"."status" = ${'active'}))
WHERE (("npm_packages"."normalized_name" = ${packageName.normalizedName}) AND ("npm_attachments"."version" = ${version}) AND ("npm_attachments"."kind" = ${'provenance'}))`,
    ),
  );
  const first = rows[0];
  if (first === undefined) {
    return null;
  }

  yield* authorizePackageRead(packageName, first.visibility);
  const storage = yield* ObjectStorage;
  const attestations = yield* Effect.forEach(
    rows,
    (row) =>
      storage.get(row.r2Key).pipe(
        Effect.flatMap((object) =>
          object === null
            ? Effect.succeed(null)
            : Effect.tryPromise({
                try: () => object.json<unknown>(),
                catch: (cause) =>
                  new StorageError({ operation: 'readAttestationJson', key: row.r2Key, cause }),
              }),
        ),
        Effect.map((bundle): PackageAttestation | null =>
          bundle === null ? null : { predicateType: predicateTypeOf(bundle), bundle },
        ),
        Effect.orElseSucceed(() => null),
      ),
    { concurrency: 1 },
  );
  const found = attestations.filter((item) => item !== null);
  return found.length === 0 ? null : found;
});

/**
 * Reads the predicate type from a bundle's in-toto statement.
 */
function predicateTypeOf(bundle: unknown): string {
  const envelope = isJsonRecord(bundle) ? bundle.dsseEnvelope : undefined;
  const payload = isJsonRecord(envelope) ? envelope.payload : undefined;
  if (typeof payload !== 'string') {
    return DEFAULT_PREDICATE_TYPE;
  }

  const decodedPayload = decodeBase64String(payload);
  const statement = parseJsonRecord(decodedPayload);
  const type = statement?.predicateType;
  return typeof type === 'string' ? type : DEFAULT_PREDICATE_TYPE;
}

/**
 * Decodes a base64 string, returning null when it is malformed.
 */
function decodeBase64String(value: string): string | null {
  try {
    return atob(value);
  } catch {
    return null;
  }
}
