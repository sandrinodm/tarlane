import type { DatabaseError } from '@tarlane/db/d1';

import { Database } from '@tarlane/db/d1';
import { Cache, Context, Effect, Layer, Option, Redacted, Schema } from 'effect';

import { RegistryConfig } from '../runtime/config.ts';

/**
 * Registry signing key in the shapes npm needs.
 */
export type RegistrySigningKey = {
  /**
   * Npm key id: `SHA256:` plus the unpadded base64 SHA-256 of the public key.
   */
  keyId: string;

  /**
   * Base64 DER SubjectPublicKeyInfo, served by `/-/npm/v1/keys`.
   */
  publicKey: string;

  /**
   * ECDSA P-256 private key used to sign versions.
   */
  privateKey: CryptoKey;
};

/**
 * A registry signature as served in `dist.signatures`.
 */
export type RegistrySignature = {
  /**
   * Key id of the signing key.
   */
  keyid: string;

  /**
   * Base64 DER ECDSA signature.
   */
  sig: string;
};

/**
 * Raised when the configured signing key cannot be imported, for example because it is not a PKCS#8
 * ECDSA P-256 key.
 */
class SigningKeyError extends Schema.TaggedError<SigningKeyError>()('SigningKeyError', {
  /**
   * Underlying import failure. It never carries the key material itself.
   */
  cause: Schema.Defect(),
}) {}

/**
 * Most distinct signing secrets one service keeps imported. A runtime has one configured secret, so
 * one entry is all that is ever used.
 */
const IMPORTED_KEYS_CAPACITY = 2;

/**
 * The armor lines around a PEM key. They are stripped before the base64 body is decoded.
 */
const PEM_BEGIN_LINE_PATTERN = /-----BEGIN [A-Z ]+-----/g;

/**
 * The closing armor line of a PEM key.
 */
const PEM_END_LINE_PATTERN = /-----END [A-Z ]+-----/g;

/**
 * Whitespace, including the line breaks PEM wraps the base64 body at.
 */
const WHITESPACE_PATTERN = /\s+/g;

/**
 * Trailing `=` padding, which npm key ids leave off.
 */
const TRAILING_BASE64_PADDING_PATTERN = /=+$/;

/**
 * ASN.1 tag of an INTEGER in DER.
 */
const DER_INTEGER_TAG = 0x02;

/**
 * ASN.1 tag of a SEQUENCE in DER.
 */
const DER_SEQUENCE_TAG = 0x30;

/**
 * The high bit of a byte. An integer whose first byte has it set reads as negative, so DER prefixes
 * it with a zero byte.
 */
const HIGH_BIT = 0x80;

/**
 * Imports, retains and uses the registry's ECDSA signing key.
 *
 * `NPM_SIGNING_PRIVATE_KEY` holds a PKCS#8 ECDSA P-256 private key, as PEM or bare base64 DER.
 * `scripts/generate-signing-key.ts` creates one.
 */
export class SigningKeys extends Context.Service<
  SigningKeys,
  {
    /**
     * The configured signing key, or null when signing is off or the key cannot be imported (which
     * is logged on every call). The import happens once per configured secret.
     */
    readonly current: Effect.Effect<RegistrySigningKey | null>;

    /**
     * Records the public half of a key so verifiers can still fetch it after a rotation. Existing
     * rows are left alone.
     */
    readonly retain: (key: RegistrySigningKey) => Effect.Effect<void, DatabaseError>;

    /**
     * Signs `<name>@<version>:<integrity>`, the message npm verifies for registry signatures. Call
     * `retain` for the key first, or a rotation leaves the signature without a public key.
     */
    readonly sign: (
      key: RegistrySigningKey,
      name: string,
      version: string,
      integrity: string,
    ) => Effect.Effect<RegistrySignature>;
  }
>()('@tarlane/npm-registry/SigningKeys') {
  /**
   * Live layer. Reads the configured secret once; the key is imported on first use, and the result
   * (also a failed import) is kept for the life of the layer.
   */
  static readonly layer: Layer.Layer<SigningKeys, never, Database | RegistryConfig> = Layer.effect(
    SigningKeys,
    Effect.gen(function* () {
      const database = yield* Database;
      const { signingPrivateKey } = yield* RegistryConfig;
      const importedKeys = yield* Cache.make({
        capacity: IMPORTED_KEYS_CAPACITY,
        lookup: (secret: string) =>
          Effect.tryPromise({
            try: () => importSigningKey(secret),
            catch: (cause) => new SigningKeyError({ cause }),
          }).pipe(Effect.orElseSucceed(() => null)),
      });

      const current = Effect.gen(function* () {
        if (Option.isNone(signingPrivateKey)) {
          return null;
        }

        const imported = yield* Cache.get(importedKeys, Redacted.value(signingPrivateKey.value));
        if (imported === null) {
          yield* Effect.logError('registry signing key could not be imported').pipe(
            Effect.annotateLogs({ event: 'npm.signing.key_invalid' }),
          );
        }

        return imported;
      });

      const retain = Effect.fn('SigningKeys.retain')(function* (key: RegistrySigningKey) {
        yield* database.query(
          'signing.retainPublicKey',
          (db) =>
            db`INSERT INTO "npm_registry_signing_keys" ${db.insert({ keyId: key.keyId, publicKey: key.publicKey })}
ON CONFLICT DO NOTHING`,
        );
      });

      const sign = Effect.fn('SigningKeys.sign')(function* (
        key: RegistrySigningKey,
        name: string,
        version: string,
        integrity: string,
      ) {
        return yield* Effect.promise(async () => {
          const message = new TextEncoder().encode(`${name}@${version}:${integrity}`);
          const p1363 = new Uint8Array(
            await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.privateKey, message),
          );
          return { keyid: key.keyId, sig: base64(p1363ToDer(p1363)) };
        });
      });
      return SigningKeys.of({ current, retain, sign });
    }),
  );
}

/**
 * Type guard checking whether `crypto.subtle.exportKey` returned a JWK object.
 */
function isExportedJsonWebKey(value: ArrayBuffer | JsonWebKey): value is JsonWebKey {
  return typeof value === 'object' && 'kty' in value;
}

/**
 * Type guard checking whether `crypto.subtle.exportKey` returned raw SPKI bytes.
 */
function isExportedArrayBuffer(value: ArrayBuffer | JsonWebKey): value is ArrayBuffer {
  return !('kty' in value);
}

/**
 * Imports a PKCS#8 P-256 key and derives its public key and npm key id.
 */
async function importSigningKey(secret: string): Promise<RegistrySigningKey> {
  const der = base64Decode(
    secret
      .replaceAll(PEM_BEGIN_LINE_PATTERN, '')
      .replaceAll(PEM_END_LINE_PATTERN, '')
      .replaceAll(WHITESPACE_PATTERN, ''),
  );
  const privateKey = await crypto.subtle.importKey(
    'pkcs8',
    der,
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign'],
  );
  const exportedJwk = await crypto.subtle.exportKey('jwk', privateKey);
  if (!isExportedJsonWebKey(exportedJwk)) {
    throw new Error('Expected JWK export for signing key.');
  }

  const publicKey = await crypto.subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', x: exportedJwk.x ?? '', y: exportedJwk.y ?? '', ext: true },
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['verify'],
  );
  const exportedSpki = await crypto.subtle.exportKey('spki', publicKey);
  if (!isExportedArrayBuffer(exportedSpki)) {
    throw new Error('Expected SPKI ArrayBuffer export for signing key.');
  }

  const spki = new Uint8Array(exportedSpki);
  const fingerprint = new Uint8Array(await crypto.subtle.digest('SHA-256', spki));
  return {
    keyId: `SHA256:${base64(fingerprint).replace(TRAILING_BASE64_PADDING_PATTERN, '')}`,
    publicKey: base64(spki),
    privateKey,
  };
}

/**
 * DER-encodes one big-endian unsigned integer.
 */
function derEncodeInteger(bytes: Uint8Array): Uint8Array {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) {
    start += 1;
  }

  const trimmed = bytes.subarray(start);
  const padded = (trimmed[0] ?? 0) & HIGH_BIT ? Uint8Array.of(0, ...trimmed) : trimmed;
  return Uint8Array.of(DER_INTEGER_TAG, padded.length, ...padded);
}

/**
 * Converts a WebCrypto (IEEE P1363 `r || s`) ECDSA signature to the DER encoding Node's
 * `crypto.verify` expects.
 */
function p1363ToDer(signature: Uint8Array): Uint8Array {
  const half = signature.length / 2;
  const r = derEncodeInteger(signature.subarray(0, half));
  const s = derEncodeInteger(signature.subarray(half));
  return Uint8Array.of(DER_SEQUENCE_TAG, r.length + s.length, ...r, ...s);
}

/**
 * Base64-encodes bytes.
 */
function base64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary);
}

/**
 * Decodes base64 into bytes.
 */
function base64Decode(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}
