import type { RedactionOptions } from '@yieldkit/logger';

import { makeLoggerLayer, parseLogLevel } from '@yieldkit/logger';

/**
 * Stable service labels across deployed Workers, local scripts and tests.
 */
export type Service = '@tarlane/web' | '@tarlane/docker-registry' | '@tarlane/npm-registry';

/**
 * Mask registry credentials outside headers too. SQL errors are already sanitized at the database
 * boundary. This covers nested fields and unexpected errors from other services.
 */
export const redaction: RedactionOptions = {
  /**
   * One-time passwords, D1 bind parameters and OAuth callback state must never enter Worker logs.
   */
  sensitiveKeys: ['npm-otp', 'params', 'oauthState', 'state', 'codeVerifier', 'authorizationCode'],

  /**
   * Registry tokens sometimes appear in error messages without an authorization scheme. OAuth
   * parameters appear in URLs and in form bodies, where the first one has no delimiter before it. A
   * lone `code=` or `state=` is kept, since it is usually an error code or a status.
   */
  scrubText: (text) =>
    text
      .replaceAll(/([?&#;](?:code|state)=)[^&#;\s]*/giu, '$1<redacted>')
      .replaceAll(/(?<![\w-])((?:code|state)=)[^&#;\s]*(?=&)/giu, '$1<redacted>')
      .replaceAll(/(?<![\w-])((?:access_token|id_token)=)[^&#;\s]*/giu, '$1<redacted>')
      .replaceAll(/\b(?:npm|dck|dbr|fnt)_[A-Za-z0-9_-]{20,}/gu, '<redacted>'),
};

/**
 * Workerd gets JSON records and a per-binding level. The same layer also works when a request fails
 * before the application can build its other services.
 */
export function workerLogger(service: Service, level?: string) {
  return makeLoggerLayer({
    service,
    format: 'json',
    minLevel: parseLogLevel(level ?? '') ?? 'Info',
    stderr: 'leveled',
    redaction,
  });
}
