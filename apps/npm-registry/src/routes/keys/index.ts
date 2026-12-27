import { Hashing } from '@tarlane/crypto';
import { registrySigningKeys } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { Effect, Option, Result, Schema } from 'effect';
import { Base64 } from 'effect/encoding';

import type { JsonRecord } from '../../runtime/json.ts';
import type { UpstreamRegistry } from '../../upstreams/config.ts';

import { jsonResponse } from '../../http/responses.ts';
import { SigningKeys } from '../../packages/signing.ts';
import { RegistryError } from '../../runtime/errors.ts';
import {
  recallUpstreamMetadata,
  rememberUpstreamMetadata,
  upstreamCacheIdentity,
  upstreamMetadataCacheRequest,
} from '../../upstreams/cache.ts';
import { getNpmPassthroughConfig } from '../../upstreams/config.ts';
import {
  fetchUpstreamText,
  parseJsonObject,
  UPSTREAM_SMALL_DOCUMENT_MAX_BYTES,
} from '../../upstreams/http.ts';

/**
 * Upstreams whose key documents are fetched at once.
 */
const UPSTREAM_KEY_CONCURRENCY = 4;

/**
 * Maximum signing key entries accepted from a single upstream registry.
 */
const MAX_KEYS_PER_UPSTREAM = 64;

/**
 * Trailing base64 padding characters stripped when formatting `SHA256:` key fingerprints.
 */
const TRAILING_BASE64_PADDING_PATTERN = /=+$/u;

/**
 * Strict schema allowlisting only npm's documented `/-/npm/v1/keys` fields.
 */
const UpstreamSigningKeySchema = Schema.Struct({
  /**
   * Key identifier referenced by package `dist.signatures` entries.
   */
  keyid: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),

  /**
   * Asymmetric key algorithm family advertised by the upstream registry.
   */
  keytype: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),

  /**
   * Signature scheme used with this public key.
   */
  scheme: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),

  /**
   * Base64-encoded SubjectPublicKeyInfo public key material.
   */
  key: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4096)),

  /**
   * Optional ISO expiration timestamp, or null when the key does not expire.
   */
  expires: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(128)))),
});

/**
 * Public signing key entry served under `/-/npm/v1/keys`.
 */
type RegistrySigningKeyEntry = Schema.Schema.Type<typeof UpstreamSigningKeySchema>;

/**
 * Decodes one upstream signing key entry, stripping any undocumented properties.
 */
const decodeUpstreamSigningKey = Schema.decodeUnknownOption(UpstreamSigningKeySchema);

/**
 * Handles `GET /-/npm/v1/keys`.
 *
 * Serves this registry's key plus, when passthrough is on, the keys of the upstream registries:
 * passthrough packages keep their upstream `dist.signatures`, and `npm audit signatures` looks
 * every key id up here. With no keys at all, npm treats the registry as unsigned, which is what a
 * 404 tells it.
 */
const handleKeys = Effect.gen(function* () {
  const signing = yield* SigningKeys;
  const key = yield* signing.current;
  const upstreamKeys = yield* passthroughKeys;
  const database = yield* Database;
  const retained = yield* database.query('signing.publicKeys', (db) =>
    Sql.readRows(
      registrySigningKeys,
      db`SELECT *
FROM "npm_registry_signing_keys"`,
    ),
  );
  if (key !== null && !retained.some((retainedKey) => retainedKey.keyId === key.keyId)) {
    retained.unshift({ keyId: key.keyId, publicKey: key.publicKey });
  }

  // Serve the configured key first, preserving stable client-facing ordering.
  const localKeys: Array<RegistrySigningKeyEntry> = retained
    .map((retainedKey) => ({
      expires: null,
      keyid: retainedKey.keyId,
      keytype: 'ecdsa-sha2-nistp256',
      scheme: 'ecdsa-sha2-nistp256',
      key: retainedKey.publicKey,
    }))
    .toSorted((a, b) => Number(b.keyid === key?.keyId) - Number(a.keyid === key?.keyId));
  const localIds = new Set(localKeys.map((local) => local.keyid));
  const keys: Array<RegistrySigningKeyEntry> = [...localKeys];
  for (const upstreamKey of upstreamKeys) {
    // First valid key for a key id wins: local keys, then upstreams in sort order.
    if (!localIds.has(upstreamKey.keyid)) {
      localIds.add(upstreamKey.keyid);
      keys.push(upstreamKey);
    }
  }

  if (keys.length === 0) {
    return yield* RegistryError.notFound('registry signing is not configured');
  }

  return jsonResponse({ keys });
});

/**
 * Public signing keys published by the enabled passthrough upstreams.
 *
 * Scoped upstreams are included: packages proxied from them keep their upstream `dist.signatures`,
 * and `npm audit signatures` needs those key ids. This does not widen trust, because a scoped
 * upstream only serves its scopes. Each upstream's `/-/npm/v1/keys` is fetched live and remembered
 * under its cache identity (binding both id and URL), so the last good answer is served while an
 * upstream is unreachable.
 */
const passthroughKeys = Effect.gen(function* () {
  const config = yield* getNpmPassthroughConfig;
  if (!config.enabled) {
    return [];
  }

  const keys = yield* Effect.forEach(config.upstreams, upstreamKeys, {
    concurrency: UPSTREAM_KEY_CONCURRENCY,
  });
  return keys.flat();
});

/**
 * Loads one upstream's validated signing keys, falling back to the cached copy bound to both
 * `upstream.id` and `upstream.url`.
 */
const upstreamKeys = Effect.fnUntraced(function* (upstream: UpstreamRegistry) {
  const identity = yield* upstreamCacheIdentity(upstream);
  const cacheRequest =
    identity === null ? null : upstreamMetadataCacheRequest(identity, 'keys', '-/npm/v1/keys');
  const { text } = yield* fetchUpstreamText(
    upstream,
    '-/npm/v1/keys',
    new Headers({ Accept: 'application/json' }),
    {},
    UPSTREAM_SMALL_DOCUMENT_MAX_BYTES,
  );
  const validated = yield* validateUpstreamKeyList(parseJsonObject(text));
  if (validated !== null) {
    if (cacheRequest !== null) {
      const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
        keys: validated,
      }).pipe(Effect.orDie);
      yield* rememberUpstreamMetadata(cacheRequest, encoded, 'application/json');
    }

    return validated;
  }

  if (cacheRequest === null) {
    return [];
  }

  const cached = parseJsonObject(yield* recallUpstreamMetadata(cacheRequest));
  return (yield* validateUpstreamKeyList(cached)) ?? [];
});

/**
 * Validates, bounds, strips unknown properties from, and verifies `SHA256:` SPKI key fingerprints
 * on an upstream `/-/npm/v1/keys` document so a malicious earlier-sorted upstream cannot shadow a
 * later-sorted upstream's `keyid`. Returns null for a document without a usable key list, so an
 * error page sent with status 200 does not replace the cached keys.
 */
const validateUpstreamKeyList = Effect.fnUntraced(function* (body: JsonRecord | null) {
  const list = body?.keys;
  if (!Array.isArray(list)) {
    return null;
  }

  const hashing = yield* Hashing;
  const validated: Array<RegistrySigningKeyEntry> = [];
  for (const rawEntry of list.slice(0, MAX_KEYS_PER_UPSTREAM)) {
    const decoded = decodeUpstreamSigningKey(rawEntry);
    if (Option.isNone(decoded)) {
      continue;
    }

    const entry = decoded.value;
    const spkiResult = Base64.decode(entry.key);
    if (Result.isFailure(spkiResult) || spkiResult.success.byteLength === 0) {
      continue;
    }

    if (entry.keyid.startsWith('SHA256:')) {
      const digest = yield* hashing.digest('SHA-256', spkiResult.success);
      const expectedKeyId = `SHA256:${Base64.encode(digest).replace(TRAILING_BASE64_PADDING_PATTERN, '')}`;
      if (entry.keyid !== expectedKeyId) {
        continue;
      }
    }

    validated.push(entry);
  }

  return list.length > 0 && validated.length === 0 ? null : validated;
});

export { handleKeys };
