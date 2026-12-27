import type { Schema } from 'effect';

import { describe, expect, it } from '@effect/vitest';
import { Hashing } from '@tarlane/crypto';
import { Effect } from 'effect';

import {
  auditFailureReasonForVerificationFailure,
  priorReplayIdentifier,
  readUnverifiedOidcClaims,
  replayIdentifier,
} from './shared.ts';

/**
 * Base64url-encodes a JSON value for unsigned test tokens.
 */
function encodeSegment(value: Schema.Json | Record<string, Schema.Json | undefined>): string {
  return btoa(JSON.stringify(value)).replaceAll('=', '').replaceAll('+', '-');
}

/**
 * Builds an unsigned compact JWT with the given payload claims.
 */
function unsignedToken(claims: Record<string, Schema.Json | undefined>): string {
  return `${encodeSegment({ alg: 'ES256', kid: 'kid' })}.${encodeSegment(claims)}.signature`;
}

/**
 * Reports whether `readUnverifiedOidcClaims` flags the given `aud` claim as Vercel's default.
 */
function detectVercelDefaultAudience(aud: Schema.Json | undefined): boolean {
  return readUnverifiedOidcClaims(
    unsignedToken({ iss: 'https://oidc.vercel.com/acme', sub: 's', aud }),
  ).hasVercelDefaultAudience;
}

describe('OIDC exchange failure reasons', () => {
  it('maps verifier diagnostics to stable reasons', () => {
    const plain = { hasVercelDefaultAudience: false };

    expect(auditFailureReasonForVerificationFailure('unsupported issuer')).toBe('unknown_issuer');
    expect(auditFailureReasonForVerificationFailure('missing jwt id')).toBe('missing_jti');
    expect(auditFailureReasonForVerificationFailure('invalid audience', plain)).toBe(
      'audience_mismatch',
    );
    expect(auditFailureReasonForVerificationFailure('invalid audience')).toBe('audience_mismatch');
    expect(
      auditFailureReasonForVerificationFailure('invalid audience', {
        hasVercelDefaultAudience: true,
      }),
    ).toBe('vercel_default_audience');
    expect(auditFailureReasonForVerificationFailure('expired token', plain)).toBe('invalid_token');
    expect(auditFailureReasonForVerificationFailure('invalid signature', plain)).toBe(
      'invalid_token',
    );
  });

  it('omits diagnostic claim context when the compact token exceeds verifier bounds', () => {
    const claims = { iss: 'https://oidc.vercel.com/acme', sub: 's', aud: 'https://vercel.com' };
    const overlongPayload = unsignedToken({ ...claims, padding: 'x'.repeat(4096) });
    const overlongCompact = unsignedToken(claims).replace(/^[^.]+/, 'x'.repeat(8192));
    for (const token of [overlongPayload, overlongCompact]) {
      expect(readUnverifiedOidcClaims(token)).toEqual({
        issuer: null,
        subject: null,
        provider: null,
        hasJti: false,
        hasVercelDefaultAudience: false,
      });
    }
  });

  it('detects the unverified Vercel default audience', () => {
    expect(detectVercelDefaultAudience('https://vercel.com')).toBe(true);
    expect(detectVercelDefaultAudience('https://vercel.com/acme')).toBe(true);
    expect(
      detectVercelDefaultAudience(['npm:registry.example.com', 'https://vercel.com/acme']),
    ).toBe(true);
    expect(detectVercelDefaultAudience('npm:registry.example.com')).toBe(false);
    expect(detectVercelDefaultAudience('https://vercel.com.evil.test')).toBe(false);
    expect(detectVercelDefaultAudience(undefined)).toBe(false);
    expect(readUnverifiedOidcClaims('not-a-jwt').hasVercelDefaultAudience).toBe(false);
  });

  it.effect(
    'derives the replay identifier of a token without jti from its signed content and namespace only',
    () =>
      Effect.gen(function* () {
        const claims = {
          iss: 'https://oidc.circleci.com/org/12345678-1234-1234-1234-123456789abc',
          sub: 'org/12345678-1234-1234-1234-123456789abc/project/p/user/u',
          iat: 1_900_000_000,
          exp: 1_900_000_300,
        };
        const job = (jobId: string) =>
          `${encodeSegment({ alg: 'ES256', kid: 'k1' })}.${encodeSegment({
            ...claims,
            'oidc.circleci.com/job-id': jobId,
          })}`;
        const [first, otherSignature, otherJob, otherNamespace] = yield* Effect.all(
          [
            replayIdentifier({ jwtId: null }, `${job('a')}.sigA`, 'package:demo'),
            replayIdentifier({ jwtId: null }, `${job('a')}.sigB`, 'package:demo'),
            replayIdentifier({ jwtId: null }, `${job('b')}.sigA`, 'package:demo'),
            replayIdentifier({ jwtId: null }, `${job('a')}.sigA`, 'install'),
          ],
          { concurrency: 1 },
        );
        expect(otherSignature).toBe(first);
        expect(otherJob).not.toBe(first);
        expect(otherNamespace).not.toBe(first);
      }).pipe(Effect.provide(Hashing.layer)),
  );

  it.effect('derives the identifier of earlier releases only where the format changed', () =>
    Effect.gen(function* () {
      const verified = {
        issuer: 'https://oidc.circleci.com/org/acme',
        subject: 'org/acme/project/p/user/u',
        jwtId: null,
        issuedAt: 1_900_000_000,
        expiresAt: 1_900_000_300,
      };
      const hashing = yield* Hashing;
      const digest = yield* hashing.digestHex(
        'SHA-256',
        'claims\0https://oidc.circleci.com/org/acme\0org/acme/project/p/user/u\u00001900000000\u00001900000300',
      );
      expect(yield* priorReplayIdentifier(verified, 'package:demo')).toBe(
        `derived:${digest}\0package:demo`,
      );
      expect(yield* priorReplayIdentifier(verified, 'install')).toBe(`derived:${digest}\0install`);
      expect(yield* priorReplayIdentifier({ ...verified, jwtId: 'id' }, 'install')).toBeNull();
      expect(yield* priorReplayIdentifier({ ...verified, issuedAt: null }, 'install')).toBeNull();
    }).pipe(Effect.provide(Hashing.layer)),
  );
});
