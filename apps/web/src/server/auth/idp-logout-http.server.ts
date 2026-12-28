import { Cause, Effect, Option, Schema } from 'effect';

import type { LogoutOutcome } from '../services/idp-logout.service.ts';
import type { LogoutTokenError } from './logout-token.server.ts';

import { sanitizeErrorCause } from './error-cause.server.ts';
import { JwksUnavailableError } from './jwks.server.ts';

/**
 * Largest request body accepted by the logout endpoints, in bytes.
 */
const MAX_BODY_BYTES = 8 * 1024;

/**
 * Matches an `Authorization` header with a bearer scheme and one token after it.
 */
const BEARER_AUTHORIZATION_PATTERN = /^Bearer +([^\s]+)$/iu;

/**
 * Subject identifier of an Okta Global Token Revocation request (RFC 9493).
 */
export type SubjectIdentifier =
  | {
      /**
       * Subject identified by email address.
       */
      format: 'email';

      /**
       * Email address of the user.
       */
      email: string;
    }
  | {
      /**
       * Subject identified by issuer and subject.
       */
      format: 'iss_sub';

      /**
       * Issuer of the subject.
       */
      iss: string;

      /**
       * Subject identifier at the issuer.
       */
      sub: string;
    };

/**
 * Schema for an email-formatted RFC 9493 subject identifier.
 */
const EmailSubjectSchema = Schema.Struct({
  /**
   * Subject identifier format discriminant.
   */
  format: Schema.Literal('email'),

  /**
   * Non-blank email address of the user.
   */
  email: Schema.String.check(Schema.makeFilter((value) => value.trim() !== '')),
});

/**
 * Schema for an issuer+subject RFC 9493 subject identifier.
 */
const IssSubSubjectSchema = Schema.Struct({
  /**
   * Subject identifier format discriminant.
   */
  format: Schema.Literal('iss_sub'),

  /**
   * Non-empty issuer of the subject.
   */
  iss: Schema.String.check(Schema.makeFilter((value) => value !== '')),

  /**
   * Non-empty subject identifier at the issuer.
   */
  sub: Schema.String.check(Schema.makeFilter((value) => value !== '')),
});

/**
 * JSON body schema for an Okta Global Token Revocation request carrying `sub_id`.
 */
const SubjectIdentifierBodySchema = Schema.fromJsonString(
  Schema.Struct({
    /**
     * RFC 9493 subject identifier object.
     */
    sub_id: Schema.Union([EmailSubjectSchema, IssSubSubjectSchema]),
  }),
);

/**
 * Decoder for Okta Global Token Revocation request bodies.
 */
const decodeSubjectIdentifierBody = Schema.decodeUnknownOption(SubjectIdentifierBodySchema);

/**
 * Reads the single `logout_token` field of a form-encoded body, or null when the content type, size
 * or fields are wrong.
 */
export const readLogoutToken = Effect.fnUntraced(function* (request: Request) {
  const contentType = request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase();
  if (contentType !== 'application/x-www-form-urlencoded') {
    return null;
  }

  const body = yield* readLimitedText(request);
  if (body === null) {
    return null;
  }

  const tokens = new URLSearchParams(body).getAll('logout_token');
  return tokens.length === 1 && tokens[0] !== '' ? (tokens[0] ?? null) : null;
});

/**
 * Reads a request body as text, returning null when it exceeds the size limit.
 */
export const readLimitedText = Effect.fnUntraced(function* (request: Request) {
  const declared = Number(request.headers.get('Content-Length') ?? 0);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return null;
  }

  if (request.body === null) {
    return '';
  }

  const reader = request.body.getReader();
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  for (;;) {
    const next = yield* Effect.promise(() => reader.read());
    if (next.done) {
      break;
    }

    const rawChunk: unknown = next.value;
    if (!ArrayBuffer.isView(rawChunk)) {
      continue;
    }

    const chunk = new Uint8Array(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength);
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) {
      yield* Effect.promise(() => reader.cancel());

      return null;
    }

    chunks.push(chunk);
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder().decode(bytes);
});

/**
 * Reads the bearer token from the Authorization header.
 */
export function bearerToken(request: Request): string | null {
  const match = BEARER_AUTHORIZATION_PATTERN.exec(request.headers.get('Authorization') ?? '');
  return match?.[1] ?? null;
}

/**
 * Parses the `sub_id` member of a revocation request body, or returns null for malformed JSON,
 * missing members and unsupported formats.
 */
export function parseSubjectIdentifier(body: string): SubjectIdentifier | null {
  const parsed = decodeSubjectIdentifierBody(body);
  return Option.isSome(parsed) ? parsed.value.sub_id : null;
}

/**
 * Logs a successful logout and returns the prepared response.
 */
export const finishLogout = Effect.fnUntraced(function* (
  provider: 'auth0' | 'okta',
  outcome: LogoutOutcome,
  response: Response,
) {
  if (outcome.replayed) {
    yield* Effect.logWarning('identity provider logout token replayed').pipe(
      Effect.annotateLogs({ event: 'auth.logout.replayed', provider }),
    );
  }

  return response;
});

/**
 * Logs a rejected request without claim values.
 */
export const logRejection = (
  provider: 'auth0' | 'okta',
  reason: string,
  error?: LogoutTokenError,
) =>
  Effect.logWarning('identity provider logout rejected').pipe(
    Effect.annotateLogs({
      event: 'auth.logout.rejected',
      provider,
      reason,
      cause: error?.detail ?? null,
    }),
  );

/**
 * Logs a rejected Auth0 or Okta request and answers with a JSON error.
 */
export const rejectLogout = Effect.fnUntraced(function* (
  provider: 'auth0' | 'okta',
  reason: string,
  status: 400,
  error?: LogoutTokenError,
) {
  yield* logRejection(provider, reason, error);

  return new Response('{"error":"invalid_request"}', {
    status,
    headers: { ...noStoreRecord(), 'Content-Type': 'application/json' },
  });
});

/**
 * Logs an unexpected failure and answers 500 without details. The failure is reduced to a sanitized
 * description first, so claims, tokens and database parameters never reach the log.
 */
export const serverError = Effect.fnUntraced(function* (
  provider: 'auth0' | 'okta',
  cause: Cause.Cause<unknown>,
) {
  const error = Cause.squash(cause);
  const isJwksError = Schema.is(JwksUnavailableError)(error);
  yield* Effect.logError(
    'identity provider logout failed',
    Cause.fail(
      new Error('logout_failed', {
        cause: isJwksError
          ? (error.detail ?? sanitizeErrorCause(error))
          : sanitizeErrorCause(error),
      }),
    ),
  ).pipe(
    Effect.annotateLogs({
      event: 'auth.logout.failed',
      provider,
      reason: isJwksError ? 'jwks_unavailable' : 'unexpected',
    }),
  );

  return new Response('{"error":"server_error"}', {
    status: 500,
    headers: { ...noStoreRecord(), 'Content-Type': 'application/json' },
  });
});

/**
 * Builds the Okta 401 response for a missing or invalid bearer token.
 */
export function unauthorized(invalidToken: boolean): Response {
  return new Response(null, {
    status: 401,
    headers: {
      ...noStoreRecord(),
      'WWW-Authenticate': invalidToken ? 'Bearer error="invalid_token"' : 'Bearer',
    },
  });
}

/**
 * Builds the 405 response for methods other than POST.
 */
export function methodNotAllowed(): Response {
  return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST' } });
}

/**
 * Builds a plain text response.
 */
export function plain(status: number, text: string): Response {
  return new Response(text, { status, headers: noStoreRecord() });
}

/**
 * Cache headers that keep intermediaries from storing logout responses.
 */
export function noStoreRecord() {
  return { 'Cache-Control': 'no-store' } as const;
}
