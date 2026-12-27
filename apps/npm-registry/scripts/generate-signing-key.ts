/**
 * Generates an ECDSA P-256 registry signing key.
 *
 * Prints the PKCS#8 private key as base64 DER for `NPM_SIGNING_PRIVATE_KEY` and the npm key id it
 * will be served under at `/-/npm/v1/keys`.
 *
 * Usage: pnpm --filter @tarlane/npm-registry exec tsx scripts/generate-signing-key.ts
 */
import { createHash, generateKeyPairSync } from 'node:crypto';

/**
 * New ECDSA P-256 key pair.
 */
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });

/**
 * PKCS#8 DER private key, the format `NPM_SIGNING_PRIVATE_KEY` expects.
 */
const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'der' });

/**
 * SubjectPublicKeyInfo DER public key served at `/-/npm/v1/keys`.
 */
const spki = publicKey.export({ type: 'spki', format: 'der' });

/**
 * Npm key id: `SHA256:` plus the unpadded base64 SHA-256 of the public key.
 */
const keyId = `SHA256:${createHash('sha256').update(spki).digest('base64').replace(/=+$/, '')}`;

/**
 * Base64-encoded PKCS#8 DER bytes for `NPM_SIGNING_PRIVATE_KEY`.
 */
const pkcs8Base64 = btoa(String.fromCharCode(...new Uint8Array(pkcs8)));

process.stdout.write(`NPM_SIGNING_PRIVATE_KEY=${pkcs8Base64}\n`);
process.stdout.write(`# key id: ${keyId}\n`);
