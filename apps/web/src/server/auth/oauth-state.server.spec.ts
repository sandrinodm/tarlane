import { runWithLayer, testEnv } from '@/test/runtime.ts';
import { Ids } from '@tarlane/crypto';
import { layerFixedClock } from '@tarlane/workers/test';
import { Effect, Layer } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import type { CookieOptions } from '../runtime/request.server.ts';
import type { OAuthProvider, OAuthState } from './oauth-state.server.ts';

import { WebConfig } from '../runtime/config.server.ts';
import { Cookies } from '../runtime/request.server.ts';
import { deriveSecretKey } from './keys.server.ts';
import {
  clearOAuthStateCookie as clearOAuthStateCookieEffect,
  readOAuthStateCookie as readOAuthStateCookieEffect,
  setOAuthStateCookie as setOAuthStateCookieEffect,
} from './oauth-state.server.ts';

const cookieStore = new Map<string, string>();
const setCookie = vi.fn<
  (name: string, value: string, _options: CookieOptions) => Map<string, string>
>((name, value) => cookieStore.set(name, value));
const deleteCookie = vi.fn<(name: string, _options: CookieOptions) => boolean>((name) =>
  cookieStore.delete(name),
);

/**
 * Cookie jar that remembers what the code under test writes, as a browser would.
 */
const cookies = Layer.succeed(
  Cookies,
  Cookies.of({
    get: (name) => Effect.sync(() => cookieStore.get(name)),
    set: (name, value, options) =>
      Effect.sync(() => {
        setCookie(name, value, options);
      }),
    delete: (name, options) =>
      Effect.sync(() => {
        deleteCookie(name, options);
      }),
  }),
);

/**
 * Random bytes 1, 2, 3, ... for sealing the same state to the same cookie.
 */
const countingIds = Layer.succeed(
  Ids,
  Ids.of({
    uuid: Effect.succeed('00000000-0000-4000-8000-000000000001'),
    randomBytes: (size) =>
      Effect.succeed(Uint8Array.from({ length: size }, (_, index) => index + 1)),
  }),
);

const FIXED_NOW_SECONDS = 1_778_000_000;
const FIXED_EXPIRES_AT = FIXED_NOW_SECONDS + 600;

/**
 * Services the OAuth state effects need, with the given session secret and clock time.
 */
function services(
  secret: string,
  ids: Layer.Layer<Ids> = Ids.layer,
  nowSeconds = FIXED_NOW_SECONDS,
) {
  return Layer.mergeAll(
    cookies,
    ids,
    WebConfig.layerFromEnv({ ...testEnv, SESSION_SECRET: secret }),
    layerFixedClock(nowSeconds * 1000),
  );
}

/**
 * Stores a provider state cookie sealed with a key derived from the secret.
 */
function setOAuthStateCookie(
  input: OAuthState,
  secret: string,
  ids?: Layer.Layer<Ids>,
  nowSeconds = FIXED_NOW_SECONDS,
): Promise<void> {
  return runWithLayer(setOAuthStateCookieEffect(input), services(secret, ids, nowSeconds));
}

/**
 * Clears a provider state cookie.
 */
function clearOAuthStateCookie(provider: OAuthProvider): Promise<void> {
  return runWithLayer(
    clearOAuthStateCookieEffect(provider),
    services('session-secret-a-0123456789abcdef01234'),
  );
}

/**
 * Reads a provider state cookie with the given secret.
 */
function readOAuthStateCookie(
  provider: OAuthProvider,
  secret: string,
  nowSeconds = FIXED_NOW_SECONDS,
): Promise<OAuthState | null> {
  return runWithLayer(
    readOAuthStateCookieEffect(provider),
    services(secret, Ids.layer, nowSeconds),
  );
}

describe('OAuth state cookie primitives', () => {
  const state: OAuthState = {
    provider: 'google',
    state: 'state-value',
    codeVerifier: 'code-verifier-value',
    nonce: 'nonce-value',
  };

  beforeEach(() => {
    cookieStore.clear();
    setCookie.mockClear();
    deleteCookie.mockClear();
  });

  it('refuses to seal state with a secret shorter than 32 characters', async () => {
    await expect(setOAuthStateCookie(state, 'x'.repeat(31))).rejects.toThrow(
      'Reference: unavailable',
    );
    expect(setCookie).not.toHaveBeenCalled();
  });

  it('sets an encrypted provider state cookie without decoded verifier material', async () => {
    await setOAuthStateCookie(state, 'session-secret-a-0123456789abcdef01234');

    const stored = cookieStore.get('__Host-tarlane_oauth_google');
    expect(stored).toBeDefined();
    const segments = stored?.split('.') ?? [];
    expect(segments).toHaveLength(3);
    expect(segments[0]).toBe('v1');

    const [, ivSegment = '', ciphertextSegment = ''] = segments;
    expect(base64UrlDecode(ivSegment)).toHaveLength(12);
    const decodedSegments = [ivSegment, ciphertextSegment]
      .map((segment) => bytesToBinaryString(base64UrlDecode(segment)))
      .join('\n');
    expect(decodedSegments).not.toContain(JSON.stringify(state));
    expect(decodedSegments).not.toContain(state.codeVerifier);
    expect(decodedSegments).not.toContain(state.state);
    expect(decodedSegments).not.toContain(state.nonce);

    expect(setCookie).toHaveBeenCalledWith('__Host-tarlane_oauth_google', stored, {
      httpOnly: true,
      maxAge: 600,
      path: '/',
      sameSite: 'lax',
      secure: true,
    });
  });

  it('clears a provider state cookie with matching security attributes', async () => {
    await clearOAuthStateCookie('github');

    expect(deleteCookie).toHaveBeenCalledWith('__Host-tarlane_oauth_github', {
      httpOnly: true,
      path: '/',
      sameSite: 'lax',
      secure: true,
    });
  });

  it.each(['okta', 'auth0'] as const)(
    'names the %s state cookie with the __Host- prefix',
    async (provider) => {
      await setOAuthStateCookie({ ...state, provider }, 'session-secret-a-0123456789abcdef01234');

      expect(cookieStore.has(`__Host-tarlane_oauth_${provider}`)).toBe(true);
      await expect(
        readOAuthStateCookie(provider, 'session-secret-a-0123456789abcdef01234'),
      ).resolves.toEqual({
        ...state,
        provider,
        expiresAt: FIXED_EXPIRES_AT,
      });
      await expect(
        readOAuthStateCookie('google', 'session-secret-a-0123456789abcdef01234'),
      ).resolves.toBeNull();
    },
  );

  it('rejects an Okta state cookie replayed on the Auth0 callback', async () => {
    await setOAuthStateCookie(
      { ...state, provider: 'okta' },
      'session-secret-a-0123456789abcdef01234',
    );
    cookieStore.set(
      '__Host-tarlane_oauth_auth0',
      cookieStore.get('__Host-tarlane_oauth_okta') ?? '',
    );

    await expect(
      readOAuthStateCookie('auth0', 'session-secret-a-0123456789abcdef01234'),
    ).resolves.toBeNull();
    await expect(
      readOAuthStateCookie('okta', 'session-secret-a-0123456789abcdef01234'),
    ).resolves.toMatchObject({
      provider: 'okta',
    });
  });

  it('reads an encrypted provider state cookie only with the matching secret', async () => {
    await setOAuthStateCookie(state, 'session-secret-a-0123456789abcdef01234');

    await expect(
      readOAuthStateCookie('google', 'session-secret-a-0123456789abcdef01234'),
    ).resolves.toEqual({
      ...state,
      expiresAt: FIXED_EXPIRES_AT,
    });
    await expect(
      readOAuthStateCookie('google', 'session-secret-b-0123456789abcdef01234'),
    ).resolves.toBeNull();
  });

  it('rejects an OAuth state cookie once its server-side expiresAt has elapsed', async () => {
    await setOAuthStateCookie(
      state,
      'session-secret-a-0123456789abcdef01234',
      Ids.layer,
      FIXED_NOW_SECONDS,
    );

    await expect(
      readOAuthStateCookie(
        'google',
        'session-secret-a-0123456789abcdef01234',
        FIXED_EXPIRES_AT - 1,
      ),
    ).resolves.toEqual({ ...state, expiresAt: FIXED_EXPIRES_AT });
    await expect(
      readOAuthStateCookie('google', 'session-secret-a-0123456789abcdef01234', FIXED_EXPIRES_AT),
    ).resolves.toBeNull();
    await expect(
      readOAuthStateCookie(
        'google',
        'session-secret-a-0123456789abcdef01234',
        FIXED_EXPIRES_AT + 120,
      ),
    ).resolves.toBeNull();
  });

  it('returns null for tampered encrypted state cookies', async () => {
    await setOAuthStateCookie(state, 'session-secret-a-0123456789abcdef01234');
    const stored = cookieStore.get('__Host-tarlane_oauth_google');
    cookieStore.set('__Host-tarlane_oauth_google', `${stored}tampered`);

    await expect(
      readOAuthStateCookie('google', 'session-secret-a-0123456789abcdef01234'),
    ).resolves.toBeNull();
  });

  it('returns null when the provider cookie is missing', async () => {
    await expect(
      readOAuthStateCookie('google', 'session-secret-a-0123456789abcdef01234'),
    ).resolves.toBeNull();
  });

  it('ignores a legacy unprefixed state cookie', async () => {
    await setOAuthStateCookie(state, 'session-secret-a-0123456789abcdef01234');
    cookieStore.set('tarlane_oauth_github', cookieStore.get('__Host-tarlane_oauth_google') ?? '');
    cookieStore.delete('__Host-tarlane_oauth_google');

    await expect(
      readOAuthStateCookie('google', 'session-secret-a-0123456789abcdef01234'),
    ).resolves.toBeNull();
  });

  it('returns null when the provider cookie has malformed sealed state', async () => {
    cookieStore.set('__Host-tarlane_oauth_google', '{');

    await expect(
      readOAuthStateCookie('google', 'session-secret-a-0123456789abcdef01234'),
    ).resolves.toBeNull();
  });

  it('returns null when the stored provider does not match the requested provider', async () => {
    await setOAuthStateCookie(
      { ...state, provider: 'github', nonce: null },
      'session-secret-a-0123456789abcdef01234',
    );
    cookieStore.set(
      '__Host-tarlane_oauth_google',
      cookieStore.get('__Host-tarlane_oauth_github') ?? '',
    );

    await expect(
      readOAuthStateCookie('google', 'session-secret-a-0123456789abcdef01234'),
    ).resolves.toBeNull();
  });

  it.each([
    ['an unknown key', { extra: 'x' }],
    ['a non-boolean forcedLogin', { forcedLogin: 'yes' }],
    ['an unsupported provider', { provider: 'gitlab' }],
    ['a missing nonce', { nonce: undefined }],
    ['a missing expiresAt', { expiresAt: undefined }],
  ])('returns null for a correctly sealed state with %s', async (_name, override) => {
    const payload = {
      provider: 'google',
      state: 's',
      codeVerifier: 'v',
      nonce: null,
      expiresAt: FIXED_EXPIRES_AT,
      ...override,
    };
    cookieStore.set(
      '__Host-tarlane_oauth_google',
      await sealWithDerivedKey(JSON.stringify(payload), 'session-secret-a-0123456789abcdef01234'),
    );

    await expect(
      readOAuthStateCookie('google', 'session-secret-a-0123456789abcdef01234'),
    ).resolves.toBeNull();
  });

  it('reads a correctly sealed state with the optional forcedLogin flag', async () => {
    cookieStore.set(
      '__Host-tarlane_oauth_google',
      await sealWithDerivedKey(
        JSON.stringify({
          provider: 'google',
          state: 's',
          codeVerifier: 'v',
          nonce: null,
          forcedLogin: false,
          expiresAt: FIXED_EXPIRES_AT,
        }),
        'session-secret-a-0123456789abcdef01234',
      ),
    );

    await expect(
      readOAuthStateCookie('google', 'session-secret-a-0123456789abcdef01234'),
    ).resolves.toEqual({
      provider: 'google',
      state: 's',
      codeVerifier: 'v',
      nonce: null,
      forcedLogin: false,
      expiresAt: FIXED_EXPIRES_AT,
    });
  });

  it('returns null when the stored state shape is invalid', async () => {
    cookieStore.set(
      '__Host-tarlane_oauth_google',
      await encryptedCookieValue(
        { provider: 'google', state: 'state-value', codeVerifier: 123, nonce: null },
        'session-secret-a-0123456789abcdef01234',
      ),
    );

    await expect(
      readOAuthStateCookie('google', 'session-secret-a-0123456789abcdef01234'),
    ).resolves.toBeNull();
  });

  describe('deterministic sealing and rejection of legacy expiry-less vectors', () => {
    const vectorSecret = 'vector-secret-0123456789abcdef0123456789';
    // Legacy vectors lacked `expiresAt` and must be rejected so expired cookies cannot live forever.
    const legacyOktaVector =
      'v1.AQIDBAUGBwgJCgsM.5N9mLMQxrkIcH9-Qt6Vc_KGWl7gqVAh_YpbiZX3gv53nPPXx5u3iGXpiDRm8h7DJlr-WZ-mURRCHfvtIO5ATHbxQ1i0jLNg3-jYl4afHv0rv6ZoOEP1sFjJlIZmwMs9urklI_LO3iKZzUKTFdrfUzS6hi0cCbdN3RSkuIVVkmMLZtzV92FrP';
    const legacyGithubVector =
      'v1.AQIDBAUGBwgJCgsM.5N9mLMQxrkIcH9-Qt61e_KjB2bh1Ahp_ZsC9ZTS2uYGvYvfx_v2lF3QjARK9tIPejbCZa_7EXQjCdblaO88MHqdcwmZqfJsu9Tk1pr-F6Ejs-mKDsXJulR4OYINrqR8kUt4';

    it('rejects legacy vectors that omit server-side expiresAt', async () => {
      cookieStore.set('__Host-tarlane_oauth_okta', legacyOktaVector);
      cookieStore.set('__Host-tarlane_oauth_github', legacyGithubVector);

      await expect(readOAuthStateCookie('okta', vectorSecret)).resolves.toBeNull();
      await expect(readOAuthStateCookie('github', vectorSecret)).resolves.toBeNull();
    });

    it('seals the same bytes for the same input, timestamp, and IV', async () => {
      await setOAuthStateCookie(
        {
          provider: 'okta',
          state: 'state-value',
          codeVerifier: 'code-verifier-value',
          nonce: 'nonce-value',
          forcedLogin: true,
        },
        vectorSecret,
        countingIds,
      );
      const first = cookieStore.get('__Host-tarlane_oauth_okta');
      cookieStore.clear();
      await setOAuthStateCookie(
        {
          provider: 'okta',
          state: 'state-value',
          codeVerifier: 'code-verifier-value',
          nonce: 'nonce-value',
          forcedLogin: true,
        },
        vectorSecret,
        countingIds,
      );

      expect(cookieStore.get('__Host-tarlane_oauth_okta')).toBe(first);
      await expect(readOAuthStateCookie('okta', vectorSecret)).resolves.toEqual({
        provider: 'okta',
        state: 'state-value',
        codeVerifier: 'code-verifier-value',
        nonce: 'nonce-value',
        forcedLogin: true,
        expiresAt: FIXED_EXPIRES_AT,
      });
    });
  });
});

/**
 * Seals a plaintext the way the application does, with the key derived from the secret.
 */
async function sealWithDerivedKey(plaintext: string, secret: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveSecretKey(secret, 'oauth-state', 'AES-GCM');
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(plaintext),
  );
  return `v1.${base64UrlEncode(iv)}.${base64UrlEncode(new Uint8Array(ciphertext))}`;
}

async function encryptedCookieValue(payload: unknown, secret: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const keyMaterial = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  const key = await crypto.subtle.importKey('raw', keyMaterial, { name: 'AES-GCM' }, false, [
    'encrypt',
  ]);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(JSON.stringify(payload)),
  );
  return `v1.${base64UrlEncode(iv)}.${base64UrlEncode(new Uint8Array(ciphertext))}`;
}

function base64UrlEncode(input: Uint8Array): string {
  return btoa(bytesToBinaryString(input))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

function base64UrlDecode(input: string): Uint8Array {
  const base64 = input.replaceAll('-', '+').replaceAll('_', '/');
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes;
}

function bytesToBinaryString(input: Uint8Array): string {
  let binary = '';
  for (const byte of input) {
    binary += String.fromCharCode(byte);
  }

  return binary;
}
