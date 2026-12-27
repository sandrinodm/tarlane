import { describe, expect, it } from 'vite-plus/test';

import type { OidcClaims, StoredWorkloadIdentity, VerifiedProviderClaims } from './types.ts';

import { providerAdapters } from './index.ts';
import { isStrictlyValid } from './schema.ts';
import { VercelWorkloadClaimsSchema, vercelWorkloadProvider } from './vercel.ts';

const OWNER_ID = 'team_AbC123def456';
const PROJECT_ID = 'prj_XyZ987uvw654';
const CUSTOM_ENV = 'env_Staging123';
const AUDIENCE = 'npm:registry.example.com';
const GLOBAL_ISSUER = 'https://oidc.vercel.com';
const TEAM_ISSUER = 'https://oidc.vercel.com/acme';

/**
 * Builds a verified Vercel build token with Tarlane's audience.
 */
function token(
  claims: OidcClaims = {},
  overrides: Partial<Omit<VerifiedProviderClaims, 'claims'>> = {},
): VerifiedProviderClaims {
  return {
    issuer: TEAM_ISSUER,
    subject: 'owner:acme:project:web:environment:production',
    audience: AUDIENCE,
    expiresAt: 2_000_000_000,
    issuedAt: 1_999_996_400,
    notBefore: 1_999_996_400,
    jwtId: null,
    ...overrides,
    claims: {
      owner: 'acme',
      owner_id: OWNER_ID,
      project: 'web',
      project_id: PROJECT_ID,
      environment: 'production',
      ...claims,
    },
  };
}

/**
 * Normalizes claims and returns the stored workload identity for them.
 */
function stored(claims: OidcClaims, audience: string | null = AUDIENCE): StoredWorkloadIdentity {
  const normalized = vercelWorkloadProvider.normalizeConfig({ type: 'vercel', claims });
  if (normalized === null || normalized.subjectOwnerId === null || normalized.subjectId === null) {
    throw new Error('invalid fixture');
  }

  const identity: StoredWorkloadIdentity = {
    provider: 'vercel',
    claimsJson: normalized.claimsJson,
    subjectOwnerId: normalized.subjectOwnerId,
    subjectId: normalized.subjectId,
  };
  if (audience !== null) {
    identity.audience = audience;
  }

  return identity;
}

const productionAndPreview = stored({
  owner_id: OWNER_ID,
  project_id: PROJECT_ID,
  environments: ['production', 'preview'],
});

describe('vercelWorkloadProvider', () => {
  it('is a read-only provider without required jti', () => {
    expect(vercelWorkloadProvider.id).toBe('vercel');
    expect(vercelWorkloadProvider.label).toBe('Vercel');
    expect(vercelWorkloadProvider.supportsPublish).toBe(false);
    expect(vercelWorkloadProvider.requiresJwtId).toBe(false);
  });

  it('is not a trusted publishing provider', () => {
    for (const adapter of providerAdapters) {
      expect(adapter.matchesIssuer(GLOBAL_ISSUER)).toBe(false);
      expect(adapter.matchesIssuer(TEAM_ISSUER)).toBe(false);
    }
  });

  describe('issuers and JWKS', () => {
    it('accepts the global and team issuer forms', () => {
      expect(vercelWorkloadProvider.matchesIssuer(GLOBAL_ISSUER)).toBe(true);
      expect(vercelWorkloadProvider.matchesIssuer(TEAM_ISSUER)).toBe(true);
      expect(vercelWorkloadProvider.matchesIssuer('https://oidc.vercel.com/acme-team-2')).toBe(
        true,
      );
    });

    it('rejects other hosts, schemes, and malformed paths', () => {
      for (const issuer of [
        'http://oidc.vercel.com',
        'https://oidc.vercel.com/',
        'https://oidc.vercel.com/Acme',
        'https://oidc.vercel.com/-acme',
        'https://oidc.vercel.com/acme/extra',
        'https://oidc.vercel.com.evil.example',
        'https://oidc.vercel.com.evil.example/acme',
        'https://evil.oidc.vercel.com',
        'https://vercel.com',
        'https://vercel.com/acme',
        'https://oidc.vercel.com:8443/acme',
        `https://oidc.vercel.com/${'a'.repeat(101)}`,
      ]) {
        expect(vercelWorkloadProvider.matchesIssuer(issuer)).toBe(false);
        expect(vercelWorkloadProvider.discoveryUrl(issuer)).toBeNull();
      }
    });

    it('builds discovery URLs for both issuer forms', () => {
      expect(vercelWorkloadProvider.discoveryUrl(GLOBAL_ISSUER)).toBe(
        'https://oidc.vercel.com/.well-known/openid-configuration',
      );
      expect(vercelWorkloadProvider.discoveryUrl(TEAM_ISSUER)).toBe(
        'https://oidc.vercel.com/acme/.well-known/openid-configuration',
      );
    });

    it('verifies every allowed issuer against the global JWKS and no other issuer', () => {
      const globalJwks = 'https://oidc.vercel.com/.well-known/jwks';
      expect(vercelWorkloadProvider.pinnedJwksUri?.(GLOBAL_ISSUER)).toBe(globalJwks);
      expect(vercelWorkloadProvider.pinnedJwksUri?.(TEAM_ISSUER)).toBe(globalJwks);
      expect(vercelWorkloadProvider.pinnedJwksUri?.('https://oidc.vercel.com/UPPER')).toBeNull();
      expect(vercelWorkloadProvider.pinnedJwksUri?.('https://evil.example/acme')).toBeNull();
    });

    it('pins JWKS to the issuer or the global oidc.vercel.com JWKS', () => {
      expect(
        vercelWorkloadProvider.allowsJwksUri(
          GLOBAL_ISSUER,
          'https://oidc.vercel.com/.well-known/jwks',
        ),
      ).toBe(true);
      expect(
        vercelWorkloadProvider.allowsJwksUri(
          TEAM_ISSUER,
          'https://oidc.vercel.com/acme/.well-known/jwks',
        ),
      ).toBe(true);
      expect(
        vercelWorkloadProvider.allowsJwksUri(
          TEAM_ISSUER,
          'https://oidc.vercel.com/.well-known/jwks',
        ),
      ).toBe(true);
    });

    it('rejects JWKS URIs on other hosts or paths', () => {
      for (const jwksUri of [
        'https://evil.example/.well-known/jwks',
        'https://oidc.vercel.com.evil/.well-known/jwks',
        'https://oidc.vercel.com.evil.example/acme/.well-known/jwks',
        'http://oidc.vercel.com/.well-known/jwks',
        'https://oidc.vercel.com/other/.well-known/jwks',
        'https://oidc.vercel.com/acme/.well-known/jwks?x=1',
        'https://oidc.vercel.com/acme/.well-known/jwks/../../evil',
        'https://oidc.vercel.com@evil.example/.well-known/jwks',
        'not a url',
      ]) {
        expect(vercelWorkloadProvider.allowsJwksUri(TEAM_ISSUER, jwksUri)).toBe(false);
      }

      expect(
        vercelWorkloadProvider.allowsJwksUri(
          'https://evil.example',
          'https://oidc.vercel.com/.well-known/jwks',
        ),
      ).toBe(false);
    });
  });

  describe('normalizeConfig', () => {
    it('returns canonical claims and the immutable ids', () => {
      const normalized = vercelWorkloadProvider.normalizeConfig({
        type: 'vercel',
        claims: {
          custom_environment_ids: ['env_b', 'env_a', 'env_b'],
          environments: ['production', 'preview', 'production'],
          project_id: PROJECT_ID,
          owner_id: OWNER_ID,
        },
      });
      expect(normalized).toEqual({
        provider: 'vercel',
        claimsJson: `{"owner_id":"${OWNER_ID}","project_id":"${PROJECT_ID}","environments":["preview","production"],"custom_environment_ids":["env_a","env_b"]}`,
        claims: {
          owner_id: OWNER_ID,
          project_id: PROJECT_ID,
          environments: ['preview', 'production'],
          custom_environment_ids: ['env_a', 'env_b'],
        },
        subjectOwnerLabel: null,
        subjectLabel: null,
        subjectOwnerId: OWNER_ID,
        subjectId: PROJECT_ID,
      });
    });

    it('produces byte-identical JSON for equal selections in any order', () => {
      const a = vercelWorkloadProvider.normalizeConfig({
        type: 'vercel',
        claims: {
          owner_id: OWNER_ID,
          project_id: PROJECT_ID,
          environments: ['production', 'preview'],
        },
      });
      const b = vercelWorkloadProvider.normalizeConfig({
        claims: {
          environments: ['preview', 'production', 'preview'],
          project_id: PROJECT_ID,
          owner_id: OWNER_ID,
        },
        type: 'vercel',
      });
      const c = vercelWorkloadProvider.normalizeConfig({
        type: 'vercel',
        claims: {
          owner_id: OWNER_ID,
          project_id: PROJECT_ID,
          environments: ['preview', 'production'],
          custom_environment_ids: [],
        },
      });

      expect(a?.claimsJson).toBe(
        `{"owner_id":"${OWNER_ID}","project_id":"${PROJECT_ID}","environments":["preview","production"]}`,
      );
      expect(b?.claimsJson).toBe(a?.claimsJson);
      expect(c?.claimsJson).toBe(a?.claimsJson);
      expect(c?.claims).not.toHaveProperty('custom_environment_ids');
    });

    it('allows custom-environment-only workloads', () => {
      expect(
        vercelWorkloadProvider.normalizeConfig({
          type: 'vercel',
          claims: {
            owner_id: OWNER_ID,
            project_id: PROJECT_ID,
            environments: [],
            custom_environment_ids: [CUSTOM_ENV],
          },
        })?.claimsJson,
      ).toBe(
        `{"owner_id":"${OWNER_ID}","project_id":"${PROJECT_ID}","environments":[],"custom_environment_ids":["${CUSTOM_ENV}"]}`,
      );
    });

    it('rejects invalid configurations', () => {
      const base = { owner_id: OWNER_ID, project_id: PROJECT_ID, environments: ['production'] };
      const invalid: Array<unknown> = [
        null,
        { type: 'vercel' },
        { type: 'github', claims: base },
        { type: 'vercel', claims: base, permissions: ['createPackage'] },
        { type: 'vercel', claims: { ...base, extra: true } },
        { type: 'vercel', claims: { ...base, owner_id: undefined } },
        { type: 'vercel', claims: { ...base, owner_id: '' } },
        { type: 'vercel', claims: { ...base, owner_id: 'team-acme' } },
        { type: 'vercel', claims: { ...base, owner_id: 'a'.repeat(65) } },
        { type: 'vercel', claims: { ...base, project_id: undefined } },
        { type: 'vercel', claims: { ...base, project_id: 'web' } },
        { type: 'vercel', claims: { ...base, project_id: 'prj_' } },
        { type: 'vercel', claims: { ...base, project_id: 'prj_has-dash' } },
        { type: 'vercel', claims: { ...base, environments: undefined } },
        { type: 'vercel', claims: { ...base, environments: [] } },
        { type: 'vercel', claims: { ...base, environments: ['staging'] } },
        { type: 'vercel', claims: { ...base, environments: ['Production'] } },
        { type: 'vercel', claims: { ...base, custom_environment_ids: ['staging'] } },
        { type: 'vercel', claims: { ...base, custom_environment_ids: ['env_'] } },
        {
          type: 'vercel',
          claims: {
            ...base,
            custom_environment_ids: Array.from({ length: 21 }, (_, index) => `env_${index}`),
          },
        },
      ];
      for (const input of invalid) {
        expect(vercelWorkloadProvider.normalizeConfig(input)).toBeNull();
      }
    });

    it('exposes the claim schema for dashboard validation', () => {
      expect(
        isStrictlyValid(VercelWorkloadClaimsSchema, {
          owner_id: OWNER_ID,
          project_id: PROJECT_ID,
          environments: ['preview'],
        }),
      ).toBe(true);
    });
  });

  describe('identityKeyFromToken', () => {
    it('reads owner_id and project_id', () => {
      expect(vercelWorkloadProvider.identityKeyFromToken(token())).toEqual({
        subjectOwnerId: OWNER_ID,
        subjectId: PROJECT_ID,
      });
      expect(
        vercelWorkloadProvider.identityKeyFromToken(token({}, { issuer: GLOBAL_ISSUER })),
      ).toEqual({
        subjectOwnerId: OWNER_ID,
        subjectId: PROJECT_ID,
      });
    });

    it('returns null for missing ids or foreign issuers', () => {
      expect(
        vercelWorkloadProvider.identityKeyFromToken(token({ owner_id: undefined })),
      ).toBeNull();
      expect(vercelWorkloadProvider.identityKeyFromToken(token({ project_id: '' }))).toBeNull();
      expect(vercelWorkloadProvider.identityKeyFromToken(token({ project_id: 42 }))).toBeNull();
      expect(
        vercelWorkloadProvider.identityKeyFromToken(
          token({}, { issuer: 'https://token.actions.githubusercontent.com' }),
        ),
      ).toBeNull();
    });
  });

  describe('matches', () => {
    it('accepts production and preview tokens from both issuer forms', () => {
      expect(vercelWorkloadProvider.matches(productionAndPreview, token())).toBe(true);
      expect(
        vercelWorkloadProvider.matches(productionAndPreview, token({ environment: 'preview' })),
      ).toBe(true);
      expect(
        vercelWorkloadProvider.matches(productionAndPreview, token({}, { issuer: GLOBAL_ISSUER })),
      ).toBe(true);
    });

    it('accepts an audience array that contains the workload audience', () => {
      expect(
        vercelWorkloadProvider.matches(productionAndPreview, token({}, { audience: [AUDIENCE] })),
      ).toBe(true);
    });

    it('rejects development tokens unless development is allowed', () => {
      expect(
        vercelWorkloadProvider.matches(productionAndPreview, token({ environment: 'development' })),
      ).toBe(false);

      const withDevelopment = stored({
        owner_id: OWNER_ID,
        project_id: PROJECT_ID,
        environments: ['development'],
      });
      expect(
        vercelWorkloadProvider.matches(
          withDevelopment,
          token({ environment: 'development', user_id: 'usr_1' }),
        ),
      ).toBe(true);
      expect(vercelWorkloadProvider.matches(withDevelopment, token())).toBe(false);
    });

    it('matches custom environments by id, never by environment name', () => {
      const custom = stored({
        owner_id: OWNER_ID,
        project_id: PROJECT_ID,
        environments: ['production'],
        custom_environment_ids: [CUSTOM_ENV],
      });
      expect(
        vercelWorkloadProvider.matches(
          custom,
          token({ environment: 'staging', custom_environment_id: CUSTOM_ENV }),
        ),
      ).toBe(true);
      // A custom environment token is not a production token, even if it claims to be.
      expect(
        vercelWorkloadProvider.matches(
          custom,
          token({ environment: 'production', custom_environment_id: 'env_other' }),
        ),
      ).toBe(false);
      expect(
        vercelWorkloadProvider.matches(
          productionAndPreview,
          token({ environment: 'production', custom_environment_id: CUSTOM_ENV }),
        ),
      ).toBe(false);
      // The custom environment slug alone never matches.
      expect(vercelWorkloadProvider.matches(custom, token({ environment: CUSTOM_ENV }))).toBe(
        false,
      );
      expect(vercelWorkloadProvider.matches(custom, token({ environment: 'staging' }))).toBe(false);
      expect(vercelWorkloadProvider.matches(custom, token({ custom_environment_id: '' }))).toBe(
        false,
      );
      expect(vercelWorkloadProvider.matches(custom, token({ custom_environment_id: 7 }))).toBe(
        false,
      );
    });

    it('accepts custom-environment-only workloads only for that custom environment', () => {
      const customOnly = stored({
        owner_id: OWNER_ID,
        project_id: PROJECT_ID,
        environments: [],
        custom_environment_ids: [CUSTOM_ENV],
      });
      expect(
        vercelWorkloadProvider.matches(customOnly, token({ custom_environment_id: CUSTOM_ENV })),
      ).toBe(true);
      expect(vercelWorkloadProvider.matches(customOnly, token())).toBe(false);
      expect(vercelWorkloadProvider.matches(customOnly, token({ environment: 'preview' }))).toBe(
        false,
      );
    });

    it('rejects owner and project mismatches', () => {
      expect(
        vercelWorkloadProvider.matches(productionAndPreview, token({ owner_id: 'team_attacker' })),
      ).toBe(false);
      expect(
        vercelWorkloadProvider.matches(productionAndPreview, token({ project_id: 'prj_other' })),
      ).toBe(false);
      expect(
        vercelWorkloadProvider.matches(
          productionAndPreview,
          token({ owner_id: OWNER_ID.toLowerCase() }),
        ),
      ).toBe(false);
    });

    it('rejects tokens with missing claims', () => {
      for (const claim of ['owner_id', 'project_id', 'environment']) {
        expect(
          vercelWorkloadProvider.matches(productionAndPreview, token({ [claim]: undefined })),
        ).toBe(false);
      }

      expect(
        vercelWorkloadProvider.matches(productionAndPreview, token({ environment: null })),
      ).toBe(false);
    });

    it('never matches on slugs or the subject', () => {
      // Same slugs and subject as the workload's project, different immutable ids.
      expect(
        vercelWorkloadProvider.matches(
          productionAndPreview,
          token({ owner: 'acme', project: 'web', owner_id: 'team_other', project_id: 'prj_other' }),
        ),
      ).toBe(false);
      // Renamed team and project with the same ids still match.
      expect(
        vercelWorkloadProvider.matches(
          productionAndPreview,
          token(
            { owner: 'renamed', project: 'renamed-web' },
            { subject: 'owner:renamed:project:x:environment:preview' },
          ),
        ),
      ).toBe(true);
      // A slug in the owner_id position is rejected.
      expect(
        vercelWorkloadProvider.matches(productionAndPreview, token({ owner_id: 'acme' })),
      ).toBe(false);
    });

    it('rejects wrong issuers', () => {
      for (const issuer of [
        'https://oidc.vercel.com.evil.example',
        'https://evil.example',
        'https://token.actions.githubusercontent.com',
        'https://oidc.vercel.com/acme/extra',
      ]) {
        expect(vercelWorkloadProvider.matches(productionAndPreview, token({}, { issuer }))).toBe(
          false,
        );
      }
    });

    it('rejects audience mismatches, including the default Vercel audience', () => {
      expect(
        vercelWorkloadProvider.matches(
          productionAndPreview,
          token({}, { audience: 'https://vercel.com/acme' }),
        ),
      ).toBe(false);
      expect(
        vercelWorkloadProvider.matches(
          productionAndPreview,
          token({}, { audience: 'npm:other.example.com' }),
        ),
      ).toBe(false);
      expect(
        vercelWorkloadProvider.matches(
          productionAndPreview,
          token({}, { audience: [AUDIENCE, 'https://vercel.com/acme'] }),
        ),
      ).toBe(false);

      // Without a stored audience snapshot, the default Vercel audience is still refused.
      const withoutAudience = stored(
        { owner_id: OWNER_ID, project_id: PROJECT_ID, environments: ['production'] },
        null,
      );
      expect(vercelWorkloadProvider.matches(withoutAudience, token())).toBe(true);
      expect(
        vercelWorkloadProvider.matches(
          withoutAudience,
          token({}, { audience: 'https://vercel.com/acme' }),
        ),
      ).toBe(false);
      expect(
        vercelWorkloadProvider.matches(
          withoutAudience,
          token({}, { audience: 'https://vercel.com' }),
        ),
      ).toBe(false);
    });

    it('fails closed on inconsistent or corrupt stored identities', () => {
      expect(
        vercelWorkloadProvider.matches({ ...productionAndPreview, provider: 'github' }, token()),
      ).toBe(false);
      expect(
        vercelWorkloadProvider.matches(
          { ...productionAndPreview, subjectOwnerId: 'team_other' },
          token(),
        ),
      ).toBe(false);
      expect(
        vercelWorkloadProvider.matches(
          { ...productionAndPreview, subjectId: 'prj_other' },
          token(),
        ),
      ).toBe(false);
      expect(
        vercelWorkloadProvider.matches({ ...productionAndPreview, claimsJson: '{' }, token()),
      ).toBe(false);
      expect(
        vercelWorkloadProvider.matches({ ...productionAndPreview, claimsJson: '[]' }, token()),
      ).toBe(false);
      expect(
        vercelWorkloadProvider.matches(
          {
            ...productionAndPreview,
            claimsJson: JSON.stringify({ owner_id: OWNER_ID, project_id: PROJECT_ID }),
          },
          token(),
        ),
      ).toBe(false);
    });
  });

  describe('metadata', () => {
    it('stores display slugs and the environment on the session', () => {
      expect(vercelWorkloadProvider.sessionMetadata(token({ environment: 'preview' }))).toEqual({
        repository: 'acme/web',
        ref: null,
        sha: null,
        runId: null,
        runAttempt: null,
        workflowRef: null,
        environment: 'preview',
      });
      expect(
        vercelWorkloadProvider.sessionMetadata(token({ owner: undefined, project: undefined }))
          .repository,
      ).toBe(`${OWNER_ID}/${PROJECT_ID}`);
    });

    it('returns audit-safe metadata', () => {
      expect(vercelWorkloadProvider.auditMetadata(token({}, { jwtId: 'jti-1' }))).toEqual({
        provider: 'vercel',
        issuer: TEAM_ISSUER,
        hasJti: true,
      });
      expect(vercelWorkloadProvider.auditMetadata(token()).hasJti).toBe(false);
    });
  });
});
