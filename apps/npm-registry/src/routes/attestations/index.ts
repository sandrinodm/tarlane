import { decodePackageSegment } from '@tarlane/npm';
import { Effect, Option, Schema } from 'effect';

import { authorizePackageRead } from '../../auth/package-read.ts';
import { versionManifestCacheHeaders } from '../../http/cache.ts';
import { jsonResponse } from '../../http/responses.ts';
import { getPackageAttestations } from '../../packages/attestations.ts';
import { RegistryConfig } from '../../runtime/config.ts';
import { RegistryError } from '../../runtime/errors.ts';
import { getNpmPassthroughConfigFor, isLocallyOwnedScope } from '../../upstreams/config.ts';
import {
  fetchUpstreamText,
  parseJsonObject,
  UPSTREAM_SMALL_DOCUMENT_MAX_BYTES,
} from '../../upstreams/http.ts';
import { upstreamErrorResponse } from '../../upstreams/metadata-rewrite.ts';
import { AttestationsResponse } from './contract.ts';

/**
 * The not-found reason in reveal mode for a malformed spec, or a version with no attestations
 * locally or upstream.
 */
const ATTESTATIONS_NOT_FOUND = 'attestations not found';

/**
 * Decodes an already-parsed upstream JSON object against {@link AttestationsResponse}.
 */
const decodeAttestationsResponse = Schema.decodeUnknownOption(AttestationsResponse);

/**
 * Handles `GET /-/npm/v1/attestations/{name}@{version}`.
 */
const handleAttestations = Effect.fn('handleAttestations')(function* (specSegment: string) {
  const { privateNotFoundMode } = yield* RegistryConfig;
  const notFoundReason = privateNotFoundMode === 'reveal' ? ATTESTATIONS_NOT_FOUND : 'not found';
  const spec = decodePackageSegment(specSegment) ?? '';
  const separator = spec.lastIndexOf('@');
  if (separator <= 0) {
    return yield* RegistryError.notFound(notFoundReason);
  }

  const auth = yield* authorizePackageRead(encodeURIComponent(spec.slice(0, separator)));
  const version = spec.slice(separator + 1);
  const attestations = yield* getPackageAttestations(auth.packageName, version);
  if (attestations === null) {
    // npm asks this registry for the attestations of passthrough packages
    // too; those live on the upstream that served the package.
    const upstream =
      auth.visibility !== null ||
      (yield* authorizePackageRead(auth.packageName)).visibility !== null ||
      (yield* isLocallyOwnedScope(auth.packageName.scope))
        ? null
        : yield* upstreamAttestations(auth.packageName.requestedName, version);
    return upstream ?? (yield* RegistryError.notFound(notFoundReason));
  }

  return jsonResponse({ attestations }, { headers: versionManifestCacheHeaders() });
});

/**
 * Fetches a passthrough package's attestations from the first upstream that has them, honoring
 * `upstream.onError === 'stop'` on errors or invalid bodies and validating 2xx responses against
 * {@link AttestationsResponse}.
 */
const upstreamAttestations = Effect.fnUntraced(function* (packageName: string, version: string) {
  const config = yield* getNpmPassthroughConfigFor(packageName);
  if (!config.enabled) {
    return null;
  }

  for (const upstream of config.upstreams) {
    const { response, text } = yield* fetchUpstreamText(
      upstream,
      `-/npm/v1/attestations/${encodeURIComponent(`${packageName}@${version}`)}`,
      new Headers({ Accept: 'application/json' }),
      {},
      UPSTREAM_SMALL_DOCUMENT_MAX_BYTES,
    );
    if (response.status === 404) {
      continue;
    }

    if (response.ok && text !== null) {
      const parsed = parseJsonObject(text);
      const decoded = parsed === null ? Option.none() : decodeAttestationsResponse(parsed);
      if (Option.isSome(decoded)) {
        return jsonResponse(decoded.value, { headers: versionManifestCacheHeaders() });
      }
    }

    if (upstream.onError !== 'continue') {
      return upstreamErrorResponse();
    }
  }

  return null;
});

export { handleAttestations };
