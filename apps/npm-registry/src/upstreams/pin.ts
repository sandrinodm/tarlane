import { Hashing, toHex } from '@tarlane/crypto';
import { Effect, Option, Redacted, Schema } from 'effect';

import type { NpmPassthroughConfig } from './config.ts';

import { RegistryConfig } from '../runtime/config.ts';

/**
 * MIME types allowed for proxied and cached upstream tarballs; anything else falls back to
 * `application/octet-stream` so an upstream cannot serve active HTML/SVG on the registry origin.
 */
const ALLOWED_TARBALL_CONTENT_TYPES = new Set([
  'application/octet-stream',
  'application/gzip',
  'application/x-gzip',
]);

/**
 * Sandbox Content-Security-Policy attached to every proxied or cached upstream tarball response.
 */
export const TARBALL_SANDBOX_CSP = "default-src 'none'; sandbox";

/**
 * Normalizes an upstream tarball `Content-Type` header to an allowlisted archive MIME type.
 */
export function sanitizeTarballContentType(value: string | null | undefined): string {
  const mediaType = value?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return ALLOWED_TARBALL_CONTENT_TYPES.has(mediaType) ? mediaType : 'application/octet-stream';
}

/**
 * Encodes an array of string components into a stable JSON string for HMAC signing.
 */
const encodePinSource = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/**
 * Matches a 64-character lowercase hex HMAC-SHA-256 tag.
 */
const HEX_SHA256_PATTERN = /^[0-9a-f]{64}$/u;

/**
 * Concurrency used when signing rewritten tarball pins for multi-upstream packuments.
 */
const PIN_SIGN_CONCURRENCY = 16;

/**
 * Decodes a validated 64-character hex string into 32 bytes.
 */
function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }

  return bytes;
}

/**
 * Computes an HMAC-SHA-256 authentication tag binding a rewritten tarball's `npm_upstream` pin to
 * `(packageName, tarballName, upstreamId)`. Returns null when no deployment HMAC secret is set.
 */
export const signUpstreamPin = Effect.fnUntraced(function* (input: {
  packageName: string;
  tarballName: string;
  upstreamId: string;
}) {
  const { oidcReplayHashSecret } = yield* RegistryConfig;
  if (Option.isNone(oidcReplayHashSecret)) {
    return null;
  }

  const hashing = yield* Hashing;
  const secret = Redacted.value(oidcReplayHashSecret.value);
  const source = encodePinSource([
    'npm.upstream.pin',
    input.packageName,
    input.tarballName,
    input.upstreamId,
  ]);
  return toHex(yield* hashing.hmacSha256(secret, source));
});

/**
 * Verifies an HMAC-SHA-256 `npm_upstream_sig` tag in constant time.
 */
export const verifyUpstreamPin = Effect.fnUntraced(function* (input: {
  packageName: string;
  tarballName: string;
  upstreamId: string;
  signature: string | null;
}) {
  if (input.signature === null || !HEX_SHA256_PATTERN.test(input.signature)) {
    return false;
  }

  const { oidcReplayHashSecret } = yield* RegistryConfig;
  if (Option.isNone(oidcReplayHashSecret)) {
    return false;
  }

  const hashing = yield* Hashing;
  const secret = Redacted.value(oidcReplayHashSecret.value);
  const source = encodePinSource([
    'npm.upstream.pin',
    input.packageName,
    input.tarballName,
    input.upstreamId,
  ]);
  const expected = yield* hashing.hmacSha256(secret, source);
  return hashing.timingSafeEqual(expected, hexToBytes(input.signature));
});

/**
 * Signs `npm_upstream` pins for the given rewritten tarball filenames when multiple upstreams are
 * configured and a deployment HMAC secret is present.
 */
export const signTarballPins = Effect.fnUntraced(function* (
  config: NpmPassthroughConfig,
  packageName: string,
  upstreamId: string,
  tarballNames: ReadonlyArray<string>,
) {
  if (config.upstreams.length <= 1 || tarballNames.length === 0) {
    return undefined;
  }

  const { oidcReplayHashSecret } = yield* RegistryConfig;
  if (Option.isNone(oidcReplayHashSecret)) {
    return undefined;
  }

  const entries = yield* Effect.forEach(
    tarballNames,
    (tarballName) =>
      signUpstreamPin({ packageName, tarballName, upstreamId }).pipe(
        Effect.map((signature) =>
          signature === null ? null : ([tarballName, signature] as const),
        ),
      ),
    { concurrency: PIN_SIGN_CONCURRENCY },
  );
  const signatures = new Map<string, string>();
  for (const entry of entries) {
    if (entry !== null) {
      signatures.set(entry[0], entry[1]);
    }
  }

  return signatures.size > 0 ? signatures : undefined;
});
