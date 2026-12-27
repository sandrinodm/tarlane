import { ObjectStorage } from '@tarlane/storage';
import { Effect, Schema } from 'effect';

import { parseJsonObject } from '../json.ts';

/**
 * Largest serialized annotations object kept inline in `manifest_json`.
 *
 * D1 rejects strings above 2,000,000 bytes, so larger annotation sets stay in the manifest object
 * stored in R2 and the projection only flags them.
 */
const MAX_INLINE_ANNOTATIONS_BYTES = 512 * 1024;

/**
 * Runtime guard for plain JSON objects.
 */
const isJsonObject = Schema.is(Schema.JsonObject);

/**
 * Bounded subset of a manifest stored in `docker_manifests.manifest_json`.
 */
export type ManifestProjection = {
  /**
   * Manifest media type declared in the body.
   */
  mediaType?: string;

  /**
   * Artifact type declared in the body.
   */
  artifactType?: string;

  /**
   * Config descriptor reduced to its media type.
   */
  config?: { mediaType: string };

  /**
   * Manifest annotations, present only when small enough to store inline.
   */
  annotations?: Schema.JsonObject;

  /**
   * True when annotations exist but are only available from the R2 manifest object.
   */
  annotationsInR2?: true;
};

/**
 * Builds the bounded projection stored in D1 for a parsed manifest body.
 */
export function projectManifest(json: unknown): ManifestProjection {
  if (!isJsonObject(json)) {
    return {};
  }

  const projection: ManifestProjection = {};
  if (typeof json.mediaType === 'string') {
    projection.mediaType = json.mediaType;
  }

  if (typeof json.artifactType === 'string') {
    projection.artifactType = json.artifactType;
  }

  if (isJsonObject(json.config)) {
    const configMediaType = json.config.mediaType;
    if (typeof configMediaType === 'string') {
      projection.config = { mediaType: configMediaType };
    }
  }

  if (isJsonObject(json.annotations)) {
    const annotations = json.annotations;
    if (
      new TextEncoder().encode(JSON.stringify(annotations)).byteLength <=
      MAX_INLINE_ANNOTATIONS_BYTES
    ) {
      projection.annotations = annotations;
    } else {
      projection.annotationsInR2 = true;
    }
  }

  return projection;
}

/**
 * Manifest row fields needed to resolve annotations.
 */
export type ManifestAnnotationSource = {
  /**
   * Stored `manifest_json` projection (or legacy full manifest JSON).
   */
  manifest_json: string;

  /**
   * R2 key of the exact manifest bytes.
   */
  r2_key: string;
};

/**
 * Loads a manifest row's annotations.
 *
 * Uses inline annotations when present and reads the R2 manifest object only for rows flagged with
 * `annotationsInR2`. Missing objects or malformed JSON yield undefined.
 */
export const loadManifestAnnotations = Effect.fnUntraced(function* (row: ManifestAnnotationSource) {
  const projection = parseJsonObject(row.manifest_json);
  if (isJsonObject(projection.annotations)) {
    return projection.annotations;
  }

  if (projection.annotationsInR2 !== true) {
    return undefined;
  }

  return yield* loadAnnotationsFromObject(row.r2_key);
});

/**
 * Reads a manifest's annotations from its R2 object; undefined when the object is gone or has none.
 */
export const loadAnnotationsFromObject = Effect.fnUntraced(function* (r2Key: string) {
  const object = yield* ObjectStorage.use((storage) => storage.get(r2Key));
  if (object === null) {
    return undefined;
  }

  const body = parseJsonObject(yield* Effect.promise(() => object.text()));
  return isJsonObject(body.annotations) ? body.annotations : undefined;
});
