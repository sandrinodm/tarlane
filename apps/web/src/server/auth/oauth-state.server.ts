import { Ids } from '@tarlane/crypto';
import { Effect, Redacted, Schema } from 'effect';

import { WebConfig } from '../runtime/config.server.ts';
import { Cookies } from '../runtime/request.server.ts';
import { nowSeconds } from '../utils.server.ts';
import { deriveSecretKey } from './keys.server.ts';

/**
 * OAuth providers supported by dashboard login state cookies.
 */
export type OAuthProvider = 'google' | 'github' | 'okta' | 'auth0';

/**
 * Short-lived OAuth callback state stored in an encoded transport cookie.
 */
export type OAuthState = {
  /**
   * OAuth provider that issued the callback state.
   */
  provider: OAuthProvider;

  /**
   * CSRF state value expected in the callback.
   */
  state: string;

  /**
   * PKCE code verifier used for token exchange.
   */
  codeVerifier: string;

  /**
   * OIDC nonce expected in the ID token, when applicable.
   */
  nonce: string | null;

  /**
   * Whether the login was started with `prompt=login` to force fresh authentication.
   */
  forcedLogin?: boolean | undefined;

  /**
   * Server-enforced expiration time in Unix seconds. Populated automatically by
   * `setOAuthStateCookie` when omitted.
   */
  expiresAt?: number | undefined;
};

/**
 * Runtime validator for supported OAuth providers in sealed state payloads.
 */
const OAuthProviderSchema = Schema.Literals(['google', 'github', 'okta', 'auth0']);

/**
 * Runtime validator for decrypted OAuth callback state payloads. It is decoded with
 * `onExcessProperty: 'error'`, so an unknown key rejects the payload.
 */
const OAuthStateSchema = Schema.Struct({
  /**
   * OAuth provider that issued the callback state.
   */
  provider: OAuthProviderSchema,

  /**
   * CSRF state value expected in the callback.
   */
  state: Schema.String,

  /**
   * PKCE code verifier used for token exchange.
   */
  codeVerifier: Schema.String,

  /**
   * OIDC nonce expected in the ID token, when applicable.
   */
  nonce: Schema.NullOr(Schema.String),

  /**
   * Whether the login was started with `prompt=login` to force fresh authentication.
   */
  forcedLogin: Schema.optional(Schema.Boolean),

  /**
   * Server-enforced expiration time in Unix seconds.
   */
  expiresAt: Schema.Int,
});

/**
 * JSON codec for sealed OAuth callback state payloads.
 */
const OAuthStateJsonSchema = Schema.fromJsonString(OAuthStateSchema);

/**
 * Encoder for sealed OAuth state JSON payloads.
 */
const encodeOAuthStateJson = Schema.encodeEffect(OAuthStateJsonSchema);

/**
 * Decoder for sealed state JSON payloads; unknown keys are an error.
 */
const decodeOAuthStateJson = Schema.decodeUnknownEffect(OAuthStateJsonSchema, {
  onExcessProperty: 'error',
});

/**
 * Version marker for the OAuth state cookie envelope.
 */
const SEALED_STATE_VERSION = 'v1';

/**
 * Number of dot-separated parts in a sealed state value: version, IV and ciphertext.
 */
const SEALED_STATE_PART_COUNT = 3;

/**
 * Recommended AES-GCM nonce length in bytes for each encrypted state cookie.
 */
const AES_GCM_IV_BYTES = 12;

/**
 * Length in characters of the base64 groups that unpadded base64url input is padded to.
 */
const BASE64_GROUP_LENGTH = 4;

/**
 * Matches the trailing `=` padding that unpadded base64url output omits.
 */
const BASE64URL_PADDING_PATTERN = /=+$/;

/**
 * OAuth state cookie name prefix.
 */
const OAUTH_STATE_COOKIE_PREFIX = '__Host-tarlane_oauth_';

/**
 * How long the browser keeps an OAuth state cookie, in seconds.
 */
export const OAUTH_STATE_COOKIE_MAX_AGE_SECONDS = 600;

/**
 * Shared security attributes for OAuth state cookies.
 */
const oauthStateCookieOptions = {
  /**
   * Prevents OAuth state access from browser JavaScript.
   */
  httpOnly: true,

  /**
   * Sends OAuth state cookies on all dashboard routes.
   */
  path: '/',

  /**
   * Allows provider redirects back to the callback route.
   */
  sameSite: 'lax',

  /**
   * Restricts OAuth state cookies to HTTPS requests.
   */
  secure: true,
} as const;

/**
 * Stores a provider OAuth state value in a short-lived cookie, sealed with a key derived from
 * `SESSION_SECRET`.
 */
export const setOAuthStateCookie = Effect.fn('OAuthState.setOAuthStateCookie')(function* (
  input: OAuthState,
) {
  const cookies = yield* Cookies;
  const secret = Redacted.value((yield* WebConfig).session.secret);
  const now = yield* nowSeconds;
  const payload = {
    ...input,
    expiresAt: input.expiresAt ?? now + OAUTH_STATE_COOKIE_MAX_AGE_SECONDS,
  };
  const sealed = yield* sealState(payload, secret);
  yield* cookies.set(cookieName(input.provider), sealed, {
    ...oauthStateCookieOptions,
    maxAge: OAUTH_STATE_COOKIE_MAX_AGE_SECONDS,
  });
});

/**
 * Clears a provider OAuth state cookie.
 */
export const clearOAuthStateCookie = Effect.fn('OAuthState.clearOAuthStateCookie')(function* (
  provider: OAuthProvider,
) {
  const cookies = yield* Cookies;
  yield* cookies.delete(cookieName(provider), oauthStateCookieOptions);
});

/**
 * Reads and validates a provider OAuth state cookie from the current request. A missing, tampered,
 * malformed or foreign-provider cookie reads as `null`.
 */
export const readOAuthStateCookie = Effect.fn('OAuthState.readOAuthStateCookie')(function* (
  provider: OAuthProvider,
) {
  const cookies = yield* Cookies;
  const secret = Redacted.value((yield* WebConfig).session.secret);
  const cookieValue = yield* cookies.get(cookieName(provider));
  if (cookieValue === undefined) {
    return null;
  }

  return yield* unsealState(cookieValue, secret).pipe(
    Effect.map((parsed): OAuthState | null => (parsed.provider === provider ? parsed : null)),
    // Any failure to open the cookie, including a crypto or schema failure, means there is no
    // state.
    Effect.orElseSucceed(() => null),
  );
});

/**
 * Builds a provider OAuth state cookie name.
 */
function cookieName(provider: OAuthProvider): string {
  return `${OAUTH_STATE_COOKIE_PREFIX}${provider}`;
}

/**
 * Authenticated-encrypts OAuth state for transport in a cookie.
 */
const sealState = Effect.fnUntraced(function* (
  input: typeof OAuthStateSchema.Type,
  secret: string,
) {
  const iv = yield* (yield* Ids).randomBytes(AES_GCM_IV_BYTES);
  const ivBuffer = new Uint8Array(new ArrayBuffer(iv.byteLength));
  ivBuffer.set(iv);
  const serialized = yield* encodeOAuthStateJson(input).pipe(Effect.orDie);
  const ciphertext = yield* Effect.promise(async () =>
    crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: ivBuffer },
      await importStateEncryptionKey(secret),
      new TextEncoder().encode(serialized),
    ),
  );
  const encodedIv = base64UrlEncode(ivBuffer);
  const encodedCiphertext = base64UrlEncode(new Uint8Array(ciphertext));
  return `${SEALED_STATE_VERSION}.${encodedIv}.${encodedCiphertext}`;
});

/**
 * The cookie value is not valid sealed OAuth state.
 */
class InvalidOAuthStateCookie extends Schema.TaggedError<InvalidOAuthStateCookie>()(
  'InvalidOAuthStateCookie',
  {},
) {}

/**
 * Decrypts and validates OAuth state from a cookie value. Fails for every malformed, tampered or
 * wrongly keyed value.
 */
const unsealState = Effect.fnUntraced(function* (value: string, secret: string) {
  const parts = value.split('.');
  if (parts.length !== SEALED_STATE_PART_COUNT) {
    return yield* new InvalidOAuthStateCookie();
  }

  const [version, encodedIv, encodedCiphertext] = parts;
  if (version !== SEALED_STATE_VERSION || !encodedIv || !encodedCiphertext) {
    return yield* new InvalidOAuthStateCookie();
  }

  const plaintext = yield* Effect.tryPromise({
    try: async () => {
      const iv = base64UrlDecode(encodedIv);
      if (iv.byteLength !== AES_GCM_IV_BYTES) {
        throw new Error('invalid_oauth_state_cookie');
      }

      return crypto.subtle.decrypt(
        { name: 'AES-GCM', iv },
        await importStateEncryptionKey(secret),
        base64UrlDecode(encodedCiphertext),
      );
    },
    catch: () => new InvalidOAuthStateCookie(),
  });
  const parsed = yield* decodeOAuthStateJson(new TextDecoder().decode(plaintext));
  const now = yield* nowSeconds;
  if (parsed.expiresAt <= now) {
    return yield* new InvalidOAuthStateCookie();
  }

  return parsed;
});

/**
 * Derives the OAuth state AES-GCM key from the configured session secret.
 */
function importStateEncryptionKey(secret: string): Promise<CryptoKey> {
  return deriveSecretKey(secret, 'oauth-state', 'AES-GCM');
}

/**
 * Encodes bytes as an unpadded base64url string.
 */
function base64UrlEncode(input: Uint8Array): string {
  return btoa(bytesToBinaryString(input))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(BASE64URL_PADDING_PATTERN, '');
}

/**
 * Decodes an unpadded base64url string into bytes.
 */
function base64UrlDecode(input: string): Uint8Array<ArrayBuffer> {
  const base64 = input.replaceAll('-', '+').replaceAll('_', '/');
  const padded = base64.padEnd(
    Math.ceil(base64.length / BASE64_GROUP_LENGTH) * BASE64_GROUP_LENGTH,
    '=',
  );
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes;
}

/**
 * Converts bytes to a binary string for platform btoa compatibility.
 */
function bytesToBinaryString(input: Uint8Array): string {
  let binary = '';
  for (const byte of input) {
    binary += String.fromCharCode(byte);
  }

  return binary;
}
