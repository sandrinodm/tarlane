import { Schema } from 'effect';
import { describe, expect, it } from 'vite-plus/test';

import type { ParsedManifest } from './manifests.ts';

import {
  configDigest,
  ManifestInvalid,
  MAX_MANIFEST_DESCRIPTORS,
  MAX_MANIFEST_JSON_DEPTH,
  MAX_MANIFEST_JSON_VALUES,
  parseManifestPayload,
  referencedBlobDigests,
  requiredBlobDigests,
  subjectDigest,
} from './manifests.ts';

/**
 * Serializes a fixture object as UTF-8 JSON bytes.
 */
function encodeJson(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

/**
 * Runs a manifest parser invocation and returns its rejection reason, or a sentinel when no
 * {@link ManifestInvalid} was thrown.
 */
function reasonOf(run: () => ParsedManifest): string {
  try {
    run();
  } catch (error) {
    if (Schema.is(ManifestInvalid)(error)) {
      return error.reason;
    }

    return 'unexpected error';
  }

  return 'no error';
}

describe('Docker manifest parsing', () => {
  it('extracts config, layer, and subject digests from OCI image manifests', () => {
    const config = `sha256:${'1'.repeat(64)}`;
    const layer = `sha256:${'2'.repeat(64)}`;
    const subject = `sha256:${'3'.repeat(64)}`;
    const manifest = parseManifestPayload(
      'application/vnd.oci.image.manifest.v1+json',
      new TextEncoder().encode(
        JSON.stringify({
          schemaVersion: 2,
          config: {
            mediaType: 'application/vnd.oci.image.config.v1+json',
            digest: config,
            size: 10,
          },
          layers: [
            { mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: layer, size: 20 },
          ],
          subject: {
            mediaType: 'application/vnd.oci.image.manifest.v1+json',
            digest: subject,
            size: 30,
          },
        }),
      ),
    );
    expect(configDigest(manifest)).toBe(config);
    expect(subjectDigest(manifest)).toBe(subject);
    expect(referencedBlobDigests(manifest)).toEqual([config, layer]);
  });

  it('extracts child manifest descriptors from Docker manifest lists', () => {
    const child = `sha256:${'4'.repeat(64)}`;
    const manifest = parseManifestPayload(
      'application/vnd.docker.distribution.manifest.list.v2+json',
      new TextEncoder().encode(
        JSON.stringify({
          schemaVersion: 2,
          manifests: [
            {
              mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
              digest: child,
              size: 50,
              platform: { os: 'linux', architecture: 'amd64' },
            },
          ],
        }),
      ),
    );
    expect(manifest.descriptors).toEqual([
      {
        targetKind: 'manifest',
        targetDigest: child,
        purpose: 'manifest',
        position: 0,
        size: 50,
        mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        artifactType: null,
        platformJson: JSON.stringify({ os: 'linux', architecture: 'amd64' }),
        urls: null,
        external: false,
      },
    ]);
    expect(referencedBlobDigests(manifest)).toEqual([]);
  });

  it('extracts subject and blob descriptors from OCI artifact manifests', () => {
    const subject = `sha256:${'5'.repeat(64)}`;
    const sbom = `sha256:${'6'.repeat(64)}`;
    const manifest = parseManifestPayload(
      'application/vnd.oci.artifact.manifest.v1+json',
      new TextEncoder().encode(
        JSON.stringify({
          schemaVersion: 2,
          artifactType: 'application/vnd.cyclonedx+json',
          subject: {
            mediaType: 'application/vnd.oci.image.manifest.v1+json',
            digest: subject,
            size: 80,
          },
          blobs: [{ mediaType: 'application/vnd.cyclonedx+json', digest: sbom, size: 90 }],
        }),
      ),
    );
    expect(subjectDigest(manifest)).toBe(subject);
    expect(referencedBlobDigests(manifest)).toEqual([sbom]);
    expect(manifest.descriptors).toContainEqual(
      expect.objectContaining({
        targetKind: 'blob',
        targetDigest: sbom,
        purpose: 'reference',
        artifactType: null,
      }),
    );
    expect(manifest.descriptors).toContainEqual(
      expect.objectContaining({
        targetKind: 'manifest',
        targetDigest: subject,
        purpose: 'subject',
        artifactType: 'application/vnd.cyclonedx+json',
      }),
    );
  });

  it('rejects unsupported media types and invalid descriptor digests', () => {
    expect(() =>
      parseManifestPayload(
        'application/vnd.docker.distribution.manifest.v1+json',
        new Uint8Array(),
      ),
    ).toThrow(/unsupported/);
    expect(() =>
      parseManifestPayload(
        'application/vnd.oci.image.manifest.v1+json',
        new TextEncoder().encode(
          JSON.stringify({
            schemaVersion: 2,
            config: {
              mediaType: 'application/vnd.oci.image.config.v1+json',
              digest: 'sha512:bad',
              size: 1,
            },
            layers: [],
          }),
        ),
      ),
    ).toThrow(/invalid descriptor digest/);
  });

  it('marks foreign layers external and excludes them from required blobs', () => {
    const config = `sha256:${'1'.repeat(64)}`;
    const foreign = `sha256:${'2'.repeat(64)}`;
    const local = `sha256:${'3'.repeat(64)}`;
    const manifest = parseManifestPayload(
      'application/vnd.docker.distribution.manifest.v2+json',
      new TextEncoder().encode(
        JSON.stringify({
          schemaVersion: 2,
          config: { digest: config, size: 1 },
          layers: [
            {
              mediaType: 'application/vnd.docker.image.rootfs.foreign.diff.tar.gzip',
              digest: foreign,
              size: 2,
              urls: ['https://example.com/l'],
            },
            {
              mediaType: 'application/vnd.docker.image.rootfs.diff.tar.gzip',
              digest: local,
              size: 3,
            },
          ],
        }),
      ),
    );
    expect(requiredBlobDigests(manifest)).toEqual([config, local]);
    expect(referencedBlobDigests(manifest)).toEqual([config, foreign, local]);
    expect(manifest.descriptors[1]).toMatchObject({
      external: true,
      urls: ['https://example.com/l'],
    });
  });

  it('treats non-distributable layers without usable urls as local and rejects non-array urls', () => {
    const digest = `sha256:${'4'.repeat(64)}`;
    const config = { mediaType: 'application/vnd.oci.image.config.v1+json', digest, size: 1 };
    const parse = (layer: { mediaType: string; urls?: string | Array<string> }) =>
      parseManifestPayload(
        'application/vnd.oci.image.manifest.v1+json',
        new TextEncoder().encode(
          JSON.stringify({ schemaVersion: 2, config, layers: [{ digest, size: 1, ...layer }] }),
        ),
      );

    const foreignType = 'application/vnd.oci.image.layer.nondistributable.v1.tar+zstd';
    // The spec makes `urls` optional: the layer must then exist locally.
    expect(requiredBlobDigests(parse({ mediaType: foreignType }))).toEqual([digest, digest]);
    expect(requiredBlobDigests(parse({ mediaType: foreignType, urls: [] }))).toEqual([
      digest,
      digest,
    ]);
    expect(
      requiredBlobDigests(parse({ mediaType: foreignType, urls: ['ftp://example.com/l'] })),
    ).toEqual([digest, digest]);
    expect(
      requiredBlobDigests(parse({ mediaType: foreignType, urls: ['https://example.com/l'] })),
    ).toEqual([digest]);
    expect(() => parse({ mediaType: 'application/vnd.oci.image.layer.v1.tar', urls: 'x' })).toThrow(
      /urls/,
    );
  });

  it('requires the fields the specs require and rejects bad sizes', () => {
    const digest = `sha256:${'4'.repeat(64)}`;
    const descriptor = { mediaType: 'application/vnd.oci.image.layer.v1.tar', digest, size: 1 };
    const imageType = 'application/vnd.oci.image.manifest.v1+json';
    const indexType = 'application/vnd.oci.image.index.v1+json';
    const dockerType = 'application/vnd.docker.distribution.manifest.v2+json';

    expect(() => parseManifestPayload(imageType, encodeJson({ schemaVersion: 2 }))).toThrow(
      /config/,
    );
    expect(() =>
      parseManifestPayload(imageType, encodeJson({ schemaVersion: 2, config: descriptor })),
    ).toThrow(/layers/);
    expect(() => parseManifestPayload(indexType, encodeJson({ schemaVersion: 2 }))).toThrow(
      /manifests/,
    );
    for (const size of [-1, 1.5, 2 ** 60, '1', null]) {
      expect(() =>
        parseManifestPayload(
          imageType,
          encodeJson({ schemaVersion: 2, config: { ...descriptor, size }, layers: [] }),
        ),
      ).toThrow(/size/);
    }

    const { size: _size, ...noSize } = descriptor;
    const { mediaType: _mediaType, ...noMediaType } = descriptor;
    expect(() =>
      parseManifestPayload(imageType, encodeJson({ schemaVersion: 2, config: noSize, layers: [] })),
    ).toThrow(/size/);
    expect(() =>
      parseManifestPayload(
        imageType,
        encodeJson({ schemaVersion: 2, config: noMediaType, layers: [] }),
      ),
    ).toThrow(/mediaType/);
    // Docker's schema 2 does not require descriptor media types; OCI does.
    expect(
      parseManifestPayload(
        dockerType,
        encodeJson({ schemaVersion: 2, config: noMediaType, layers: [] }),
      ).descriptors,
    ).toHaveLength(1);
    // Empty `layers` and empty `manifests` are allowed.
    expect(
      parseManifestPayload(indexType, encodeJson({ schemaVersion: 2, manifests: [] })).descriptors,
    ).toEqual([]);
    expect(() =>
      parseManifestPayload(
        imageType,
        encodeJson({
          schemaVersion: 2,
          config: { ...descriptor, mediaType: 'application/vnd.oci.empty.v1+json' },
          layers: [descriptor],
        }),
      ),
    ).toThrow(/artifactType/);
  });

  it('rejects an empty artifactType where one is required', () => {
    const digest = `sha256:${'5'.repeat(64)}`;
    const empty = { mediaType: 'application/vnd.oci.empty.v1+json', digest, size: 2 };
    const config = { mediaType: 'application/vnd.oci.image.config.v1+json', digest, size: 2 };
    const imageType = 'application/vnd.oci.image.manifest.v1+json';
    const image = { schemaVersion: 2, artifactType: '', layers: [] };

    expect(
      reasonOf(() => parseManifestPayload(imageType, encodeJson({ ...image, config: empty }))),
    ).toBe('invalid_manifest');
    expect(
      reasonOf(() =>
        parseManifestPayload(
          'application/vnd.oci.artifact.manifest.v1+json',
          encodeJson({ schemaVersion: 2, artifactType: '' }),
        ),
      ),
    ).toBe('invalid_manifest');
    // The image spec lets an image with a real config state an empty artifactType.
    expect(reasonOf(() => parseManifestPayload(imageType, encodeJson({ ...image, config })))).toBe(
      'no error',
    );
  });

  it('compares media types without case and returns the lowercase form', () => {
    const bytes = encodeJson({ schemaVersion: 2, manifests: [] });
    expect(
      parseManifestPayload('Application/VND.OCI.Image.Index.v1+JSON; charset=utf-8', bytes)
        .mediaType,
    ).toBe('application/vnd.oci.image.index.v1+json');
  });

  it('rejects invalid UTF-8 and a byte order mark', () => {
    const indexType = 'application/vnd.oci.image.index.v1+json';
    const valid = encodeJson({ schemaVersion: 2, manifests: [], annotations: { note: '~' } });
    const invalidUtf8 = valid.map((byte) => (byte === 0x7e ? 0xff : byte));

    expect(reasonOf(() => parseManifestPayload(indexType, valid))).toBe('no error');
    expect(() => parseManifestPayload(indexType, invalidUtf8)).toThrow(
      'manifest is not valid UTF-8',
    );
    expect(
      reasonOf(() => parseManifestPayload(indexType, new Uint8Array([0xef, 0xbb, 0xbf, ...valid]))),
    ).toBe('invalid_json');
  });

  it('caps the layers and index children one manifest may list', () => {
    const digest = `sha256:${'5'.repeat(64)}`;
    const descriptor = { mediaType: 'application/vnd.oci.image.layer.v1.tar', digest, size: 1 };
    const image = (count: number) =>
      encodeJson({
        schemaVersion: 2,
        config: descriptor,
        layers: Array.from({ length: count }, () => descriptor),
      });
    const index = (count: number) =>
      encodeJson({ schemaVersion: 2, manifests: Array.from({ length: count }, () => descriptor) });
    const imageType = 'application/vnd.oci.image.manifest.v1+json';
    const indexType = 'application/vnd.oci.image.index.v1+json';

    expect(MAX_MANIFEST_DESCRIPTORS).toBe(1024);
    expect(parseManifestPayload(imageType, image(1024)).descriptors).toHaveLength(1025);
    expect(() => parseManifestPayload(imageType, image(1025))).toThrow(/maximum is 1024/);
    expect(parseManifestPayload(indexType, index(1024)).descriptors).toHaveLength(1024);
    expect(() => parseManifestPayload(indexType, index(1025))).toThrow(/maximum is 1024/);
  });

  it('throws ManifestInvalid with a typed reason', () => {
    const digest = `sha256:${'6'.repeat(64)}`;
    const full = { mediaType: 'application/vnd.oci.image.layer.v1.tar', digest, size: 1 };
    const imageType = 'application/vnd.oci.image.manifest.v1+json';
    expect(reasonOf(() => parseManifestPayload('text/plain', new Uint8Array()))).toBe(
      'unsupported_media_type',
    );
    expect(reasonOf(() => parseManifestPayload(imageType, new TextEncoder().encode('{')))).toBe(
      'invalid_json',
    );
    expect(reasonOf(() => parseManifestPayload(imageType, encodeJson({ schemaVersion: 1 })))).toBe(
      'invalid_schema_version',
    );
    expect(
      reasonOf(() =>
        parseManifestPayload(
          imageType,
          encodeJson({ schemaVersion: 2, config: { ...full, digest: 'sha512:bad' }, layers: [] }),
        ),
      ),
    ).toBe('invalid_descriptor_digest');
    expect(
      reasonOf(() =>
        parseManifestPayload(imageType, encodeJson({ schemaVersion: 2, config: 'x' })),
      ),
    ).toBe('invalid_descriptor');
    expect(
      reasonOf(() =>
        parseManifestPayload(
          imageType,
          encodeJson({ schemaVersion: 2, config: full, layers: [{ ...full, urls: 1 }] }),
        ),
      ),
    ).toBe('invalid_descriptor_urls');
    expect(
      reasonOf(() =>
        parseManifestPayload(imageType, encodeJson({ schemaVersion: 2, config: full })),
      ),
    ).toBe('invalid_manifest');
    expect(
      reasonOf(() =>
        parseManifestPayload(
          imageType,
          encodeJson({
            schemaVersion: 2,
            layers: Array.from({ length: MAX_MANIFEST_DESCRIPTORS + 1 }, () => ({ digest })),
          }),
        ),
      ),
    ).toBe('too_many_descriptors');
  });

  it('rejects deeply nested and high-cardinality JSON payloads before JSON.parse allocates', () => {
    const imageType = 'application/vnd.oci.image.manifest.v1+json';
    const tooDeep = new TextEncoder().encode(
      `${'['.repeat(MAX_MANIFEST_JSON_DEPTH + 1)}${']'.repeat(MAX_MANIFEST_JSON_DEPTH + 1)}`,
    );
    expect(reasonOf(() => parseManifestPayload(imageType, tooDeep))).toBe('invalid_json');
    expect(() => parseManifestPayload(imageType, tooDeep)).toThrow(/maximum nesting depth/);

    // Craft a ~4 MiB payload of empty arrays (~1.3M containers) like the OOM vector.
    const manyArrays = new TextEncoder().encode(
      `{"schemaVersion":2,"x":[${'[],'.repeat(1_300_000)}[]]}`,
    );
    expect(manyArrays.byteLength).toBeGreaterThan(3_900_000);
    expect(reasonOf(() => parseManifestPayload(imageType, manyArrays))).toBe('invalid_json');
    expect(() => parseManifestPayload(imageType, manyArrays)).toThrow(/maximum value count/);

    // Primitive-heavy arrays are also bounded by value count.
    const manyNumbers = new TextEncoder().encode(`[${'0,'.repeat(MAX_MANIFEST_JSON_VALUES)}0]`);
    expect(reasonOf(() => parseManifestPayload(imageType, manyNumbers))).toBe('invalid_json');
  });
});
