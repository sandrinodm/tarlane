import { describe, expect, it } from '@effect/vitest';
import { Effect, Exit } from 'effect';

import { ManifestInvalid, decodeManifestPayload } from './effect.ts';
import {
  MANIFEST_INVALID_REASONS,
  MAX_MANIFEST_DESCRIPTORS,
  parseManifestPayload,
} from './manifests.ts';

const imageType = 'application/vnd.oci.image.manifest.v1+json';
const digest = `sha256:${'7'.repeat(64)}`;
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const mediaType = 'application/vnd.oci.image.layer.v1.tar';
const full = { mediaType, digest, size: 1 };

/**
 * One rejected payload per reason, with the exact client-visible message (`null` where the text is
 * the JSON engine's).
 */
const cases = [
  {
    reason: 'unsupported_media_type',
    mediaType: 'application/vnd.docker.distribution.manifest.v1+json',
    bytes: new Uint8Array(),
    message:
      'unsupported manifest media type: application/vnd.docker.distribution.manifest.v1+json',
  },
  {
    reason: 'invalid_json',
    mediaType: imageType,
    bytes: new TextEncoder().encode('{'),
    message: null,
  },
  {
    reason: 'invalid_schema_version',
    mediaType: imageType,
    bytes: encode({ schemaVersion: 1 }),
    message: 'invalid manifest schema version',
  },
  {
    reason: 'too_many_descriptors',
    mediaType: imageType,
    bytes: encode({
      schemaVersion: 2,
      layers: Array.from({ length: MAX_MANIFEST_DESCRIPTORS + 1 }, () => ({ digest })),
    }),
    message:
      `manifest lists ${MAX_MANIFEST_DESCRIPTORS + 1} descriptors; ` +
      `the maximum is ${MAX_MANIFEST_DESCRIPTORS}`,
  },
  {
    reason: 'invalid_descriptor',
    mediaType: imageType,
    bytes: encode({ schemaVersion: 2, config: 'x' }),
    message: 'invalid descriptor',
  },
  {
    reason: 'invalid_descriptor_digest',
    mediaType: imageType,
    bytes: encode({ schemaVersion: 2, config: { ...full, digest: 'sha512:bad' }, layers: [] }),
    message: 'invalid descriptor digest',
  },
  {
    reason: 'invalid_descriptor_urls',
    mediaType: imageType,
    bytes: encode({ schemaVersion: 2, config: full, layers: [{ ...full, urls: 'x' }] }),
    message: 'invalid descriptor urls',
  },
  {
    reason: 'invalid_manifest',
    mediaType: imageType,
    bytes: encode({ schemaVersion: 2, config: full }),
    message: 'invalid manifest: layers: Missing key',
  },
] as const;

describe('decodeManifestPayload', () => {
  it('covers every rejection reason', () => {
    const reasons = cases.map((entry) => entry.reason);
    expect(reasons).toHaveLength(MANIFEST_INVALID_REASONS.length);
    expect(new Set(reasons)).toEqual(new Set(MANIFEST_INVALID_REASONS));
  });

  for (const entry of cases) {
    it.effect(`fails with ${entry.reason}`, () =>
      Effect.gen(function* () {
        const error = yield* decodeManifestPayload(entry.mediaType, entry.bytes).pipe(Effect.flip);
        expect(error).toBeInstanceOf(ManifestInvalid);
        expect(error._tag).toBe('ManifestInvalid');
        expect(error.reason).toBe(entry.reason);
        if (entry.message === null) {
          expect(error.message.length).toBeGreaterThan(0);
        } else {
          expect(error.message).toBe(entry.message);
        }
      }),
    );
  }

  it.effect('decodes a valid OCI image manifest like parseManifestPayload', () =>
    Effect.gen(function* () {
      const bytes = encode({
        schemaVersion: 2,
        config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest, size: 10 },
        layers: [{ mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest, size: 20 }],
      });
      expect(yield* decodeManifestPayload(`${imageType}; charset=utf-8`, bytes)).toEqual(
        parseManifestPayload(`${imageType}; charset=utf-8`, bytes),
      );
    }),
  );

  it.effect('turns an unexpected throw into a defect', () =>
    Effect.gen(function* () {
      // A proxied Uint8Array makes TextDecoder throw a TypeError, which is not a manifest
      // rejection.
      const poisonedBytes = new Proxy(new Uint8Array(), {
        get() {
          throw new TypeError('unexpected buffer read failure');
        },
      });
      const exit = yield* Effect.exit(decodeManifestPayload(imageType, poisonedBytes));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(exit.cause.reasons.some((reason) => reason._tag === 'Die')).toBe(true);
      }
    }),
  );
});
