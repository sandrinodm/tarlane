import { applyD1Migrations } from 'cloudflare:test';
import { Effect, Logger, References } from 'effect';
import { createPublicKey, verify } from 'node:crypto';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { Env } from '../env.ts';

import { testEnv } from '../test/env.ts';
import { runRegistry } from '../test/run.ts';
import { SigningKeys } from './signing.ts';

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Narrows a SubtleCrypto key generation result to a key pair.
 */
function isCryptoKeyPair(value: CryptoKey | CryptoKeyPair): value is CryptoKeyPair {
  return 'privateKey' in value && 'publicKey' in value;
}

/**
 * Narrows an exported PKCS#8 key result to an ArrayBuffer.
 */
function isArrayBuffer(value: ArrayBuffer | JsonWebKey): value is ArrayBuffer {
  return value instanceof ArrayBuffer;
}

/**
 * Generates a PKCS#8 ECDSA P-256 private key as bare base64 DER.
 */
async function generatePkcs8(): Promise<string> {
  const generated = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  if (!isCryptoKeyPair(generated)) {
    throw new Error('Expected ECDSA key pair');
  }

  const exported = await crypto.subtle.exportKey('pkcs8', generated.privateKey);
  if (!isArrayBuffer(exported)) {
    throw new Error('Expected PKCS#8 ArrayBuffer');
  }

  const pkcs8 = new Uint8Array(exported);
  return btoa(String.fromCharCode(...pkcs8));
}

/**
 * Whether a `crypto.subtle.importKey` call imports a PKCS#8 private key.
 */
function isPrivateImport(call: Array<unknown>): boolean {
  return call[0] === 'pkcs8';
}

/**
 * Runs `use` against the SigningKeys of a runtime built from `settings`. Passing the same env
 * object again reuses that runtime and its key cache.
 */
function withSigningKeys<A, E>(
  runEnv: Env,
  use: (keys: SigningKeys['Service']) => Effect.Effect<A, E>,
) {
  return runRegistry(runEnv, SigningKeys.use(use));
}

describe('SigningKeys', () => {
  it('has no key when signing is not configured', async () => {
    const { NPM_SIGNING_PRIVATE_KEY: _configured, ...unconfigured } = testEnv;
    await expect(withSigningKeys(unconfigured, (keys) => keys.current)).resolves.toBeNull();
  });

  it('imports the configured key once, however often it is asked', async () => {
    const configured: Env = { ...testEnv, NPM_SIGNING_PRIVATE_KEY: await generatePkcs8() };
    const importKey = vi.spyOn(crypto.subtle, 'importKey');

    const keys = await withSigningKeys(configured, (service) =>
      Effect.all([service.current, service.current, service.current], { concurrency: 1 }),
    );
    expect(keys[0]?.keyId).toMatch(/^SHA256:/);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).toBe(keys[0]);
    expect(importKey.mock.calls.filter(isPrivateImport)).toHaveLength(1);
  });

  it('logs an unusable key on every call without importing it again', async () => {
    const broken: Env = { ...testEnv, NPM_SIGNING_PRIVATE_KEY: btoa('not a pkcs8 key') };
    const events: Array<unknown> = [];
    const logger = Logger.make<unknown, void>(({ fiber }) => {
      events.push(fiber.getRef(References.CurrentLogAnnotations).event);
    });
    const importKey = vi.spyOn(crypto.subtle, 'importKey');

    const keys = await withSigningKeys(broken, (service) =>
      Effect.all([service.current, service.current], { concurrency: 1 }).pipe(
        Effect.provide(Logger.layer([logger])),
      ),
    );
    expect(keys).toEqual([null, null]);
    expect(events).toEqual(['npm.signing.key_invalid', 'npm.signing.key_invalid']);
    expect(importKey.mock.calls.filter((call) => call[0] === 'pkcs8')).toHaveLength(1);
  });

  it('signs name, version and integrity so npm can verify it, and retains the public key', async () => {
    const configured: Env = { ...testEnv, NPM_SIGNING_PRIVATE_KEY: await generatePkcs8() };
    const { key, signature } = await withSigningKeys(configured, (service) =>
      Effect.gen(function* () {
        const currentKey = yield* service.current;
        if (currentKey === null) {
          return yield* Effect.die(new Error('Expected configured signing key'));
        }

        yield* service.retain(currentKey);
        const signed = yield* service.sign(currentKey, 'signed-pkg', '1.2.3', 'sha512-abc');
        return { key: currentKey, signature: signed };
      }),
    );
    const publicKey = createPublicKey(
      `-----BEGIN PUBLIC KEY-----\n${key.publicKey}\n-----END PUBLIC KEY-----`,
    );
    expect(signature.keyid).toBe(key.keyId);
    expect(
      verify(
        'sha256',
        new TextEncoder().encode('signed-pkg@1.2.3:sha512-abc'),
        publicKey,
        Uint8Array.from(atob(signature.sig), (char) => char.charCodeAt(0)),
      ),
    ).toBe(true);
    const retained = await testEnv.DB.prepare(
      'SELECT public_key FROM npm_registry_signing_keys WHERE key_id = ?',
    )
      .bind(key.keyId)
      .first<{ public_key: string }>();
    expect(retained?.public_key).toBe(key.publicKey);
  });
});
