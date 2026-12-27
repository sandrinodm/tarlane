import { Context, Effect, Layer } from 'effect';

import { toHex } from './crypto.ts';

/**
 * Digest algorithms supported by Web Crypto.
 */
export type HashAlgorithm = 'SHA-1' | 'SHA-256' | 'SHA-384' | 'SHA-512';

/**
 * Hashing and message authentication over Web Crypto.
 *
 * Failures are defects: Web Crypto only rejects for unsupported algorithms or malformed keys, which
 * are programming errors. Strings are UTF-8 encoded. The live layer is built directly on
 * `crypto.subtle`; the unstable `effect/crypto` modules are deliberately not used until they
 * stabilise.
 */
export class Hashing extends Context.Service<
  Hashing,
  {
    /**
     * Raw digest bytes.
     */
    readonly digest: (
      algorithm: HashAlgorithm,
      data: Uint8Array | string,
    ) => Effect.Effect<Uint8Array>;

    /**
     * Lowercase hex digest.
     */
    readonly digestHex: (
      algorithm: HashAlgorithm,
      data: Uint8Array | string,
    ) => Effect.Effect<string>;

    /**
     * HMAC-SHA-256 over `data` with a raw key. An empty key is a defect: it signs nothing.
     */
    readonly hmacSha256: (
      key: Uint8Array | string,
      data: Uint8Array | string,
    ) => Effect.Effect<Uint8Array>;

    /**
     * Compares two byte strings without leaking where they differ. Inputs of different lengths are
     * never equal, but the comparison still walks the longer input.
     */
    readonly timingSafeEqual: (a: Uint8Array, b: Uint8Array) => boolean;
  }
>()('@tarlane/crypto/Hashing') {
  /**
   * Live layer backed by `crypto.subtle`.
   */
  static readonly layer: Layer.Layer<Hashing> = Layer.sync(Hashing, makeHashing);
}

/**
 * Raw digest of a string or byte input.
 */
function digest(algorithm: HashAlgorithm, data: Uint8Array | string): Effect.Effect<Uint8Array> {
  return Effect.promise(
    async () => new Uint8Array(await crypto.subtle.digest(algorithm, bytesOf(data))),
  );
}

/**
 * Builds the Web Crypto implementation of the Hashing service.
 */
function makeHashing(): Hashing['Service'] {
  return Hashing.of({
    digest,
    digestHex: (algorithm, data) => Effect.map(digest(algorithm, data), toHex),
    hmacSha256: (key, data) =>
      Effect.promise(async () => {
        const cryptoKey = await crypto.subtle.importKey(
          'raw',
          bytesOf(key),
          { name: 'HMAC', hash: 'SHA-256' },
          false,
          ['sign'],
        );
        return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, bytesOf(data)));
      }),
    timingSafeEqual,
  });
}

/**
 * UTF-8 encodes strings and ensures byte views are backed by a standard `ArrayBuffer`.
 */
function bytesOf(data: Uint8Array | string): Uint8Array<ArrayBuffer> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

/**
 * Compares two byte strings by folding every byte difference, and the length difference, into one
 * accumulator so the time depends only on the longer input.
 */
function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  let difference = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index++) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }

  return difference === 0;
}
