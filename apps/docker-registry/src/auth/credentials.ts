import { tokenPrefixForSecret } from '@tarlane/credentials';
import { hashTokenSecret } from '@tarlane/credentials/effect';
import { dockerCredentials } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { isAddressAllowedByCidrs } from '@tarlane/net';
import { runInBackground } from '@tarlane/workers';
import { Effect } from 'effect';

import { nowSeconds } from '../runtime/time.ts';
import { parseJsonStringArray } from '../storage/json.ts';

/**
 * A Docker source credential that authenticated a request.
 */
type DockerCredential = {
  /**
   * Credential id from `docker_credentials`.
   */
  id: string;

  /**
   * Human-readable name chosen when the credential was created.
   */
  name: string;

  /**
   * Credential kind. An `admin` credential is unrestricted only while its owner exists and is an
   * administrator; every other bearer is limited by grants.
   */
  kind: 'admin' | 'automation' | 'temporary';

  /**
   * JSON array of CIDR ranges the caller's address must fall in.
   */
  cidrWhitelistJson: string;
};

/**
 * Extracts Docker Basic auth credentials from an Authorization header.
 */
export { extractBasicCredentials } from '@tarlane/credentials';

/**
 * Authenticates a raw Docker source credential against active stored rows.
 */
export const authenticateCredential = Effect.fn('authenticateCredential')(function* (
  secret: string,
  request: Request,
) {
  const database = yield* Database;
  const now = yield* nowSeconds;
  const tokenHash = yield* hashTokenSecret(secret);
  const row = yield* database.query('dockerCredentials.authenticate', (db) =>
    Sql.first(
      {
        id: dockerCredentials.fields.id,
        name: dockerCredentials.fields.name,
        kind: dockerCredentials.fields.kind,
        cidrWhitelistJson: dockerCredentials.fields.cidrWhitelistJson,
      },
      db`SELECT "docker_credentials"."id",
  "docker_credentials"."name",
  "docker_credentials"."kind",
  "docker_credentials"."cidr_whitelist_json" AS "cidrWhitelistJson"
FROM "docker_credentials"
WHERE (("docker_credentials"."token_prefix" = ${tokenPrefixForSecret(secret)}) AND ("docker_credentials"."token_hash" = ${tokenHash}) AND ("docker_credentials"."revoked_at" IS NULL) AND ((("docker_credentials"."expires_at" IS NULL) OR ("docker_credentials"."expires_at" > ${now})))) LIMIT ${1}`,
    ),
  );
  if (row === undefined) {
    return null;
  }

  return isRequestAllowedByCidr(row.cidrWhitelistJson, request)
    ? (row satisfies DockerCredential)
    : null;
});

/**
 * Minimum seconds between `last_used_at` writes for one credential.
 */
const LAST_USED_THROTTLE_SECONDS = 5 * 60;

/**
 * Records that a credential authenticated at the token endpoint.
 *
 * The write runs in the background and is not awaited. It happens only when `last_used_at` is null
 * or older than five minutes. Failures are logged, never surfaced.
 */
export const touchCredentialLastUsed = Effect.fn('touchCredentialLastUsed')(function* (
  credentialId: string,
) {
  yield* runInBackground(
    Effect.gen(function* () {
      const database = yield* Database;
      const now = yield* nowSeconds;
      yield* database.query(
        'dockerCredentials.touchLastUsed',
        (db) =>
          db`UPDATE "docker_credentials" SET "last_used_at" = ${now}
WHERE (("docker_credentials"."id" = ${credentialId}) AND ((("docker_credentials"."last_used_at" IS NULL) OR ("docker_credentials"."last_used_at" < ${now - LAST_USED_THROTTLE_SECONDS}))))`,
      );
    }),
  );
});

/**
 * Checks whether the request source IP satisfies credential CIDR restrictions.
 *
 * Fails closed: an allow-list that is not a JSON array of strings denies every request, because
 * treating it as empty would allow every address.
 */
export function isRequestAllowedByCidr(cidrWhitelistJson: string, request: Request): boolean {
  const cidrs = parseJsonStringArray(cidrWhitelistJson);
  return cidrs !== null && isAddressAllowedByCidrs(request.headers.get('CF-Connecting-IP'), cidrs);
}
