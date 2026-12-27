import { describe, expect, it } from 'vite-plus/test';

import type { OidcClaims, VerifiedProviderClaims } from './types.ts';

import { circleciProvider } from './circleci.ts';

const ORG = '94b40e60-cfd5-486f-a04b-507abf27a83d';
const PROJECT = 'ff4d0d0d-5033-48c5-81e6-7c14a4715837';
const PIPELINE = 'c959a6e7-5b83-4bc1-b46f-37bf13513490';
const CONTEXT = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';

const config = {
  type: 'circleci',
  claims: {
    'oidc.circleci.com/org-id': ORG,
    'oidc.circleci.com/project-id': PROJECT,
    'oidc.circleci.com/pipeline-definition-id': PIPELINE,
    'oidc.circleci.com/context-ids': [CONTEXT],
    'oidc.circleci.com/vcs-origin': 'github.com/acme/widget',
  },
  permissions: ['createStagedPackage'],
};

function token(
  claims: OidcClaims,
  issuer = `https://oidc.circleci.com/org/${ORG}`,
): VerifiedProviderClaims {
  return {
    issuer,
    subject: `org/${ORG}/project/${PROJECT}/user/u`,
    audience: 'npm:npm.example.test',
    expiresAt: 0,
    issuedAt: null,
    notBefore: null,
    jwtId: null,
    claims: {
      'oidc.circleci.com/project-id': PROJECT,
      'oidc.circleci.com/pipeline-definition-id': PIPELINE,
      'oidc.circleci.com/context-ids': [CONTEXT, 'b1b2c3d4-e5f6-7890-abcd-ef1234567890'],
      'oidc.circleci.com/vcs-origin': 'github.com/acme/widget',
      ...claims,
    },
  };
}

/**
 * A matching token that also carries the organization id claim.
 */
function orgClaim(value: OidcClaims[string]) {
  return token({ 'oidc.circleci.com/org-id': value });
}

describe('circleciProvider', () => {
  const normalized = circleciProvider.normalizeConfig(config);

  it('normalizes configurations with immutable ids from the claims', () => {
    expect(normalized).toMatchObject({
      provider: 'circleci',
      repositoryOwner: 'acme',
      repositoryName: 'widget',
      repositoryId: PROJECT,
      repositoryOwnerId: ORG,
    });
  });

  it('rejects malformed configurations', () => {
    expect(
      circleciProvider.normalizeConfig({
        ...config,
        claims: { ...config.claims, 'oidc.circleci.com/org-id': 'x' },
      }),
    ).toBeNull();
    expect(
      circleciProvider.normalizeConfig({ ...config, permissions: ['deletePackage'] }),
    ).toBeNull();
  });

  it('matches tokens from the configured organization, project, pipeline, repository, and context', () => {
    expect(normalized).not.toBeNull();
    expect(circleciProvider.matches(normalized!, token({}))).toBe(true);
  });

  it('rejects tokens that differ in any configured claim', () => {
    expect(
      circleciProvider.matches(normalized!, token({}, `https://oidc.circleci.com/org/${PROJECT}`)),
    ).toBe(false);
    expect(
      circleciProvider.matches(
        normalized!,
        token({ 'oidc.circleci.com/pipeline-definition-id': PROJECT }),
      ),
    ).toBe(false);
    expect(
      circleciProvider.matches(
        normalized!,
        token({ 'oidc.circleci.com/vcs-origin': 'github.com/acme/other' }),
      ),
    ).toBe(false);
    expect(
      circleciProvider.matches(normalized!, token({ 'oidc.circleci.com/context-ids': [] })),
    ).toBe(false);
  });

  it('checks the organization id claim whenever the token carries one', () => {
    expect(circleciProvider.matches(normalized!, orgClaim(ORG))).toBe(true);
    expect(circleciProvider.matches(normalized!, orgClaim(ORG.toUpperCase()))).toBe(true);
    for (const value of [PROJECT, '', null, 5, [ORG]]) {
      expect(circleciProvider.matches(normalized!, orgClaim(value))).toBe(false);
    }
  });

  it('records the job id as the run, or the workflow id without one', () => {
    const ids = {
      'oidc.circleci.com/vcs-ref': 'refs/heads/main',
      'oidc.circleci.com/job-id': 'job-1',
      'oidc.circleci.com/workflow-id': 'workflow-1',
    };
    expect(circleciProvider.sessionMetadata(token(ids))).toEqual({
      repository: 'github.com/acme/widget',
      ref: 'refs/heads/main',
      sha: null,
      runId: 'job-1',
      runAttempt: null,
      workflowRef: PIPELINE,
      environment: null,
    });
    expect(
      circleciProvider.sessionMetadata(token({ ...ids, 'oidc.circleci.com/job-id': '' })).runId,
    ).toBe('workflow-1');
  });

  it('refuses JWKS URIs that leave the issuer path or are not plain URLs', () => {
    const issuer = `https://oidc.circleci.com/org/${ORG}`;
    for (const jwksUri of [
      issuer,
      `${issuer}/`,
      `${issuer}/../${PROJECT}/jwks`,
      `${issuer}/./jwks`,
      `${issuer}/%2e%2e/${PROJECT}/jwks`,
      `${issuer}/..%2f${PROJECT}/jwks`,
      `${issuer}/..\\${PROJECT}/jwks`,
      `${issuer}/jwks?x=1`,
      `${issuer}/jwks#x`,
      `${issuer}/jwks `,
      `${issuer}evil/jwks`,
      `https://user@oidc.circleci.com/org/${ORG}/jwks`,
      `https://oidc.circleci.com:8443/org/${ORG}/jwks`,
      `http://oidc.circleci.com/org/${ORG}/jwks`,
      'not a url',
      '',
    ]) {
      expect(circleciProvider.allowsJwksUri(issuer, jwksUri)).toBe(false);
    }

    expect(circleciProvider.allowsJwksUri('https://evil.example', 'https://evil.example/j')).toBe(
      false,
    );
  });

  it('only trusts JWKS URIs under the organization issuer', () => {
    const issuer = `https://oidc.circleci.com/org/${ORG}`;
    expect(circleciProvider.allowsJwksUri(issuer, `${issuer}/.well-known/jwks-pub.json`)).toBe(
      true,
    );
    expect(circleciProvider.allowsJwksUri(issuer, 'https://oidc.circleci.com/org/other/jwks')).toBe(
      false,
    );
  });
});
