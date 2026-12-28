import { Context, Effect, Layer, Option, Redacted, Schema } from 'effect';

import { WebConfig } from '../runtime/config.server.ts';
import { Cookies } from '../runtime/request.server.ts';
import {
  deriveSecretKey,
  MIN_SESSION_SECRET_LENGTH,
  SESSION_SECRET_TOO_SHORT,
} from './keys.server.ts';

/**
 * Dashboard authentication cookie name. The `__Host-` prefix makes browsers require `Secure`,
 * `Path=/`, and no `Domain`, so sibling subdomains cannot set or shadow it.
 */
const SESSION_COOKIE_NAME = '__Host-tarlane_auth';

/**
 * Version tag prefixed to signed cookie values so the format can evolve.
 */
const COOKIE_FORMAT_VERSION = 'v1';

/**
 * Matches the trailing `=` padding that unpadded base64url output omits.
 */
const BASE64URL_PADDING_PATTERN = /=+$/;

/**
 * Matches a string made only of base64url characters.
 */
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/;

/**
 * Attributes applied to every session cookie write.
 */
const SESSION_COOKIE_ATTRIBUTES = {
  /**
   * Hidden from page scripts.
   */
  httpOnly: true,

  /**
   * Valid for the whole site, as the `__Host-` prefix requires.
   */
  path: '/',

  /**
   * Sent on top-level navigations from other sites, which the OAuth redirect needs.
   */
  sameSite: 'lax',

  /**
   * Only sent over HTTPS, as the `__Host-` prefix requires.
   */
  secure: true,
} as const;

/**
 * Dashboard data stored in the signed HTTP-only session cookie.
 */
export type AppSessionData = {
  /**
   * Opaque database-backed session token used for revocation and audit records.
   */
  sessionId?: string;
};

/**
 * Dashboard session bound to the current request, as an Effect service.
 *
 * The cookie is named `__Host-tarlane_auth`, has the format `v1.<payload>.<signature>` and is
 * signed with a key derived from `SESSION_SECRET` (fixed vectors in the spec pin the bytes).
 * `SESSION_SECRET` is checked when a session is used, not when the layer is built.
 */
export class Session extends Context.Service<
  Session,
  {
    /**
     * Verified session data of the request's cookie; empty when the cookie is missing or fails
     * verification. It does not reflect writes made by this request.
     */
    readonly data: Effect.Effect<AppSessionData>;

    /**
     * Replaces the session data and writes a freshly signed cookie.
     */
    readonly update: (data: AppSessionData) => Effect.Effect<void>;

    /**
     * Deletes the session cookie.
     */
    readonly clear: Effect.Effect<void>;
  }
>()('@tarlane/web/Session') {
  /**
   * Session over the request cookies and the validated config.
   */
  static readonly layer: Layer.Layer<Session, never, Cookies | WebConfig> = Layer.effect(
    Session,
    Effect.gen(function* () {
      const cookies = yield* Cookies;
      const settings = (yield* WebConfig).session;

      /**
       * Cookie settings and the signing key; dies when the secret is too short.
       */
      const prepare = Effect.gen(function* () {
        const secret = Redacted.value(settings.secret);
        if (secret.length < MIN_SESSION_SECRET_LENGTH) {
          return yield* Effect.die(new Error(SESSION_SECRET_TOO_SHORT));
        }

        const key = yield* Effect.promise(() => signingKey(secret));
        return { key, maxAge: settings.absoluteLifetimeSeconds };
      });

      return Session.of({
        data: Effect.gen(function* () {
          const { key } = yield* prepare;
          const value = yield* cookies.get(SESSION_COOKIE_NAME);
          return yield* Effect.promise(() => readSessionCookie(value, key));
        }),
        update: Effect.fn('Session.update')(function* (data) {
          const { key, maxAge } = yield* prepare;
          const value = yield* Effect.promise(() => signSessionData({ ...data }, key));
          yield* cookies.set(SESSION_COOKIE_NAME, value, { ...SESSION_COOKIE_ATTRIBUTES, maxAge });
        }),
        clear: Effect.gen(function* () {
          if (Redacted.value(settings.secret).length < MIN_SESSION_SECRET_LENGTH) {
            return yield* Effect.die(new Error(SESSION_SECRET_TOO_SHORT));
          }

          return yield* cookies.delete(SESSION_COOKIE_NAME, { ...SESSION_COOKIE_ATTRIBUTES });
        }),
      });
    }),
  );
}

/**
 * Derives the HMAC-SHA256 key used to sign and verify session cookies.
 */
function signingKey(secret: string): Promise<CryptoKey> {
  return deriveSecretKey(secret, 'session-cookie', 'HMAC');
}

/**
 * Serializes and signs session data as `v1.<payload>.<signature>`.
 */
export async function signSessionData(data: AppSessionData, key: CryptoKey): Promise<string> {
  const encodedData = encodeBase64Url(new TextEncoder().encode(JSON.stringify(data)));
  const payload = `${COOKIE_FORMAT_VERSION}.${encodedData}`;
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  return `${payload}.${encodeBase64Url(new Uint8Array(signature))}`;
}

/**
 * Verifies a signed cookie value and returns its data, or empty data when the value is missing,
 * malformed, or fails signature verification.
 */
export async function readSessionCookie(
  value: string | undefined,
  key: CryptoKey,
): Promise<AppSessionData> {
  const [version, payload, signature, ...rest] = value?.split('.') ?? [];
  if (
    version !== COOKIE_FORMAT_VERSION ||
    payload === undefined ||
    signature === undefined ||
    rest.length > 0
  ) {
    return {};
  }

  const signatureBytes = decodeBase64Url(signature);
  if (signatureBytes === null) {
    return {};
  }

  // `verify` compares in constant time.
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    signatureBytes,
    new TextEncoder().encode(`${version}.${payload}`),
  );
  if (!valid) {
    return {};
  }

  const payloadBytes = decodeBase64Url(payload);
  if (payloadBytes === null) {
    return {};
  }

  return parseSessionPayload(payloadBytes);
}

/**
 * Schema for the JSON payload stored inside a verified session cookie.
 */
const SessionPayloadJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    /**
     * Opaque database-backed session token, when present.
     */
    sessionId: Schema.optional(Schema.Unknown),
  }),
);

/**
 * Decoder for verified session cookie JSON payloads.
 */
const decodeSessionPayload = Schema.decodeUnknownOption(SessionPayloadJsonSchema);

/**
 * Parses verified session cookie payload bytes into {@link AppSessionData}. Signed but unparsable
 * payloads are treated like a missing cookie.
 */
function parseSessionPayload(payloadBytes: Uint8Array): AppSessionData {
  const parsed = decodeSessionPayload(new TextDecoder().decode(payloadBytes));
  if (Option.isSome(parsed) && typeof parsed.value.sessionId === 'string') {
    return { sessionId: parsed.value.sessionId };
  }

  return {};
}

/**
 * Encodes bytes as unpadded base64url.
 */
function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary)
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(BASE64URL_PADDING_PATTERN, '');
}

/**
 * Decodes unpadded base64url, returning `null` for invalid input.
 */
function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> | null {
  if (!BASE64URL_PATTERN.test(value)) {
    return null;
  }

  try {
    const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/'));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}
