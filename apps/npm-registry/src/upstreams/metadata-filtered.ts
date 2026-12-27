import { Effect, Schema } from 'effect';

import type { NpmPassthroughConfig } from './config.ts';

import { nowMillis } from '../runtime/time.ts';
import { signTarballPins } from './cache.ts';
import { fetchUpstreamText, parseJsonObject, UPSTREAM_METADATA_MAX_BYTES } from './http.ts';
import {
  collectRemoteTarballNames,
  rewriteManifestTarball,
  upstreamErrorResponse,
  upstreamMetadataHeaders,
  upstreamMetadataRequestHeaders,
} from './metadata-rewrite.ts';
import { filterPackumentByReleaseAge, resolveManifestFromPackument } from './release-age.ts';

/**
 * Content type of a single version manifest.
 */
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';

/**
 * Encodes a rewritten manifest without `Schema.Json`'s WeakMap pass.
 */
const encodeJsonObject = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/**
 * Resolves version metadata through a release-age-filtered upstream packument.
 *
 * Once a higher-priority upstream returns a valid 200 packument for the package, a version blocked
 * by `minReleaseAgeSeconds` (or absent from that packument) stops immediately instead of falling
 * through to lower-priority upstreams.
 */
export const fetchFilteredUpstreamVersionMetadata = Effect.fnUntraced(function* (params: {
  publicUrl: string;
  packageName: string;
  versionOrTag: string;
  request: Request;
  config: NpmPassthroughConfig;
}) {
  const { publicUrl, packageName, versionOrTag, request, config } = params;
  const path = encodeURIComponent(packageName);

  for (const upstream of config.upstreams) {
    const { response, text } = yield* fetchUpstreamText(
      upstream,
      path,
      upstreamMetadataRequestHeaders(request, {
        accept: 'application/json',
        ifNoneMatch: null,
      }),
      {},
      UPSTREAM_METADATA_MAX_BYTES,
    );
    if (response.status === 404) {
      continue;
    }

    const body = parseJsonObject(text);
    if (body === null) {
      if (upstream.onError === 'continue') {
        continue;
      }

      return {
        response: upstreamErrorResponse(),
        upstreamId: upstream.id,
      };
    }

    const filtered = filterPackumentByReleaseAge(body, {
      minReleaseAgeSeconds: config.minReleaseAgeSeconds,
      nowMs: yield* nowMillis,
    });
    const resolved = resolveManifestFromPackument(filtered, versionOrTag);
    if (resolved === null) {
      return null;
    }

    const pinSignatures = yield* signTarballPins(
      config,
      packageName,
      upstream.id,
      collectRemoteTarballNames(resolved.manifest),
    );
    const rewrittenBody = rewriteManifestTarball(
      publicUrl,
      resolved.manifest,
      packageName,
      upstream.id,
      resolved.version,
      pinSignatures,
    );
    return {
      response: new Response(encodeJsonObject(rewrittenBody), {
        status: 200,
        headers: upstreamMetadataHeaders(new Headers(), JSON_CONTENT_TYPE, 'Authorization', null),
      }),
      upstreamId: upstream.id,
    };
  }

  return null;
});
