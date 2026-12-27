import type { ParsedManifest } from '@tarlane/oci';

import { parseReference, subjectDigest } from '@tarlane/oci';
import { Effect, Predicate } from 'effect';

import { dockerHeaders } from '../../http/headers.ts';
import { DockerRegistryError } from '../../runtime/errors.ts';

/**
 * A manifest reference from the URL: either a tag or a digest.
 */
export type ManifestReference = NonNullable<ReturnType<typeof parseReference>>;

/**
 * Inputs used to build the 201 response for a pushed manifest.
 */
export type ManifestPushedResponseInput = {
  /**
   * Repository receiving the pushed manifest.
   */
  repository: string;

  /**
   * Verified content digest of the pushed manifest.
   */
  digest: string;

  /**
   * Parsed manifest payload.
   */
  parsed: ParsedManifest;

  /**
   * Request reference, either a tag or a digest.
   */
  reference: ManifestReference;

  /**
   * Deduplicated tags moved by the push.
   */
  tags: Array<string>;
};

/**
 * Most `?tag=` parameters accepted on one manifest push. The OCI spec asks registries to support at
 * least 10.
 */
const MAX_TAGS_PER_PUSH = 50;

/**
 * Failure for a reference that does not parse, or names no manifest or tag in the repository.
 */
export function manifestUnknown(): DockerRegistryError {
  return DockerRegistryError.create(404, 'MANIFEST_UNKNOWN', 'manifest unknown');
}

/**
 * Failure for a push to a reference that is neither a valid tag nor a valid digest.
 */
export function invalidPushReference(reference: string): DockerRegistryError {
  return reference.includes(':')
    ? DockerRegistryError.create(400, 'DIGEST_INVALID', 'invalid manifest digest')
    : DockerRegistryError.create(400, 'TAG_INVALID', 'invalid tag');
}

/**
 * Builds the 201 answer to a manifest push. It names the digest and location, the subject the OCI
 * spec asks for, and the tags pushed alongside a digest reference.
 */
export function manifestPushedResponse({
  repository,
  digest,
  parsed,
  reference,
  tags,
}: ManifestPushedResponseInput): Response {
  const subject = subjectDigest(parsed);
  const headers = dockerHeaders({
    'Docker-Content-Digest': digest,
    Location: `/v2/${repository}/manifests/${digest}`,
  });
  if (subject !== null) {
    headers.set('OCI-Subject', subject);
  }

  // Tags pushed alongside a digest reference are confirmed per the OCI spec.
  if (reference.type === 'digest' && tags.length > 0) {
    headers.set('OCI-Tag', tags.join(', '));
  }

  return new Response(null, { status: 201, headers });
}

/**
 * Resolves the tags a manifest push moves: the tag reference itself, or the de-duplicated `?tag=`
 * parameters of a push by digest (OCI end-7b).
 */
export function requestedTags(
  reference: ManifestReference,
  queryTags: Array<string>,
): Effect.Effect<Array<string>, DockerRegistryError> {
  if (reference.type === 'tag') {
    return Effect.succeed([reference.value]);
  }

  const tags = [...new Set(queryTags)];
  if (tags.length > MAX_TAGS_PER_PUSH) {
    return Effect.fail(
      DockerRegistryError.create(
        414,
        'TAG_INVALID',
        `at most ${MAX_TAGS_PER_PUSH} tags can be pushed per manifest`,
      ),
    );
  }

  const invalid = tags.find((tag) => parseReference(tag)?.type !== 'tag');
  return invalid === undefined
    ? Effect.succeed(tags)
    : Effect.fail(DockerRegistryError.create(400, 'TAG_INVALID', `invalid tag: ${invalid}`));
}

/**
 * Checks that a manifest's own `mediaType` field, when present, agrees with the Content-Type it was
 * pushed with.
 */
export function bodyMediaTypeMatches(manifest: ParsedManifest): boolean {
  if (!Predicate.isObject(manifest.json)) {
    return true;
  }

  const mediaType = manifest.json.mediaType;
  return mediaType === undefined || mediaType === manifest.mediaType;
}

/**
 * Decides whether an `Accept` header allows a manifest media type.
 *
 * Parses the header as media ranges with optional q values and applies RFC 9110 section 12.5.1: the
 * most specific range that matches the media type decides (`type/subtype` over `type/*` over the
 * full wildcard), and `q=0` on that range excludes the type even when a broader range would accept
 * it. Ranges match case-insensitively. A missing or empty header accepts anything.
 */
export function acceptsManifest(acceptHeader: string | null, mediaType: string): boolean {
  if (acceptHeader === null || acceptHeader.trim() === '') {
    return true;
  }

  const [type = '', subtype = ''] = mediaType.toLowerCase().split('/');
  let bestSpecificity = -1;
  let accepted = false;
  for (const entry of acceptHeader.split(',')) {
    const [range = '', ...params] = entry.split(';').map((part) => part.trim().toLowerCase());
    const [rangeType = '', rangeSubtype = ''] = range.split('/');
    const specificity = rangeSpecificity(rangeType, rangeSubtype, type, subtype);
    if (specificity < 0) {
      continue;
    }

    const quality = params.find((param) => param.startsWith('q='));
    const allowed = quality === undefined || Number.parseFloat(quality.slice(2)) > 0;
    // Equally specific ranges: any that allows the type wins.
    if (specificity > bestSpecificity || (specificity === bestSpecificity && allowed)) {
      bestSpecificity = specificity;
      accepted = allowed;
    }
  }

  return accepted;
}

/**
 * How specifically a media range matches a media type: 2 for an exact match, 1 for `type/*`, 0 for
 * the full wildcard and -1 for no match.
 */
function rangeSpecificity(
  rangeType: string,
  rangeSubtype: string,
  type: string,
  subtype: string,
): number {
  if (rangeType === '*' && (rangeSubtype === '*' || rangeSubtype === '')) {
    return 0;
  }

  if (rangeType !== type) {
    return -1;
  }

  if (rangeSubtype === '*') {
    return 1;
  }

  return rangeSubtype === subtype ? 2 : -1;
}
