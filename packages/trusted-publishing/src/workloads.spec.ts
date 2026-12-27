import { Array as EffectArray, Schema } from 'effect';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vite-plus/test';

import type {
  NormalizedWorkloadConfig,
  OidcClaims,
  OidcProviderAdapter,
  OidcProviderId,
  StoredWorkloadIdentity,
  VerifiedProviderClaims,
} from './types.ts';

import { circleciProvider } from './circleci.ts';
import { githubProvider } from './github.ts';
import { gitlabProvider } from './gitlab.ts';
import { getProviderAdapter, providerAdapters } from './index.ts';
import { TrustedPublisherPermissionSchema } from './permissions.ts';
import { isStrictlyValid } from './schema.ts';
import {
  canonicalizeWorkloadClaims,
  DEFAULT_PUBLISH_GRANT_ACTIONS,
  defaultWorkloadName,
  detectWorkloadProviderByIssuer,
  getWorkloadProviderAdapter,
  grantActionsFromNpmPermissions,
  npmPermissionsFromGrantActions,
  workloadProviderAdapters,
} from './workloads.ts';

const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';
const GITLAB_ISSUER = 'https://gitlab.com';
const CIRCLE_ORG = '94b40e60-cfd5-486f-a04b-507abf27a83d';
const CIRCLE_PROJECT = 'ff4d0d0d-5033-48c5-81e6-7c14a4715837';
const CIRCLE_PIPELINE = 'c959a6e7-5b83-4bc1-b46f-37bf13513490';
const CIRCLE_CONTEXT_A = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
const CIRCLE_CONTEXT_B = 'b1b2c3d4-e5f6-7890-abcd-ef1234567890';
const CIRCLE_ISSUER = `https://oidc.circleci.com/org/${CIRCLE_ORG}`;
const AUDIENCE = 'npm:registry.example.com';

/**
 * The OIDC issuer that the fixture tokens of a provider are signed by.
 */
function issuerFor(provider: OidcProviderId): string {
  if (provider === 'github') {
    return GITHUB_ISSUER;
  }

  if (provider === 'gitlab') {
    return GITLAB_ISSUER;
  }

  return CIRCLE_ISSUER;
}

/**
 * Builds a verified token for an issuer with the given claims.
 */
function token(
  issuer: string,
  claims: OidcClaims,
  overrides: Partial<Omit<VerifiedProviderClaims, 'claims' | 'issuer'>> = {},
): VerifiedProviderClaims {
  return {
    issuer,
    subject: 'subject',
    audience: AUDIENCE,
    expiresAt: 2_000_000_000,
    issuedAt: 1_999_999_000,
    notBefore: null,
    jwtId: 'jti-1',
    ...overrides,
    claims,
  };
}

const githubClaims = {
  repository: 'acme/widget',
  repository_id: '101',
  repository_owner_id: '202',
  workflow_ref: 'acme/widget/.github/workflows/release.yml@refs/heads/main',
  environment: 'production',
};

const gitlabClaims = {
  project_path: 'group/sub/widget',
  project_id: '303',
  namespace_id: '404',
  ci_config_ref_uri: 'gitlab.com/group/sub/widget//.gitlab-ci.yml@refs/heads/main',
  environment: 'production',
};

const circleClaims = {
  'oidc.circleci.com/project-id': CIRCLE_PROJECT,
  'oidc.circleci.com/pipeline-definition-id': CIRCLE_PIPELINE,
  'oidc.circleci.com/context-ids': [CIRCLE_CONTEXT_A, CIRCLE_CONTEXT_B],
  'oidc.circleci.com/vcs-origin': 'github.com/acme/widget',
};

/**
 * Per-provider fixture matrix: stored configurations (with immutable ids) and tokens that both
 * should and should not match.
 */
const matrix: Array<{
  provider: OidcProviderId;
  legacy: OidcProviderAdapter;
  identities: Array<{ claims: OidcClaims; subjectOwnerId: string; subjectId: string }>;
  tokens: Array<VerifiedProviderClaims>;
}> = [
  {
    provider: 'github',
    legacy: githubProvider,
    identities: [
      { claims: { repository: 'acme/widget' }, subjectOwnerId: '202', subjectId: '101' },
      {
        claims: { repository: 'acme/widget', workflow_ref: { file: 'release.yml' } },
        subjectOwnerId: '202',
        subjectId: '101',
      },
      {
        claims: {
          repository: 'acme/widget',
          workflow_ref: { file: 'release.yml' },
          environment: 'production',
        },
        subjectOwnerId: '202',
        subjectId: '101',
      },
      {
        claims: { repository: 'acme/widget', workflow_ref: githubClaims.workflow_ref },
        subjectOwnerId: '202',
        subjectId: '101',
      },
      {
        claims: { repository: 'acme/widget', environment: 'staging' },
        subjectOwnerId: '202',
        subjectId: '101',
      },
      { claims: { repository: 'acme/widget' }, subjectOwnerId: '999', subjectId: '101' },
      { claims: { repository: 'acme/other' }, subjectOwnerId: '202', subjectId: '101' },
    ],
    tokens: [
      token(GITHUB_ISSUER, githubClaims),
      token(GITHUB_ISSUER, { ...githubClaims, repository_id: 101, repository_owner_id: 202 }),
      token(GITHUB_ISSUER, { ...githubClaims, environment: 'staging' }),
      token(GITHUB_ISSUER, {
        ...githubClaims,
        workflow_ref: 'acme/widget/.github/workflows/ci.yml@refs/heads/main',
      }),
      token(GITHUB_ISSUER, { ...githubClaims, repository_id: '102' }),
      token(GITHUB_ISSUER, { ...githubClaims, repository_owner_id: undefined }),
      token(GITHUB_ISSUER, { ...githubClaims, repository: 'acme/other' }),
      token(GITLAB_ISSUER, githubClaims),
    ],
  },
  {
    provider: 'gitlab',
    legacy: gitlabProvider,
    identities: [
      { claims: { project_path: 'group/sub/widget' }, subjectOwnerId: '404', subjectId: '303' },
      {
        claims: { project_path: 'group/sub/widget', ci_config_ref_uri: { file: '.gitlab-ci.yml' } },
        subjectOwnerId: '404',
        subjectId: '303',
      },
      {
        claims: {
          project_path: 'group/sub/widget',
          ci_config_ref_uri: { file: 'release.yml' },
          environment: 'production',
        },
        subjectOwnerId: '404',
        subjectId: '303',
      },
      {
        claims: { project_path: 'group/sub/widget', environment: 'production' },
        subjectOwnerId: '404',
        subjectId: '303',
      },
      { claims: { project_path: 'group/sub/widget' }, subjectOwnerId: '404', subjectId: '999' },
    ],
    tokens: [
      token(GITLAB_ISSUER, gitlabClaims),
      token(GITLAB_ISSUER, { ...gitlabClaims, project_id: 303, namespace_id: 404 }),
      token(GITLAB_ISSUER, { ...gitlabClaims, environment: 'review' }),
      token(GITLAB_ISSUER, {
        ...gitlabClaims,
        ci_config_ref_uri: 'gitlab.com/group/sub/widget//release.yml@refs/heads/main',
      }),
      token(GITLAB_ISSUER, { ...gitlabClaims, namespace_id: '405' }),
      token(GITLAB_ISSUER, { ...gitlabClaims, project_path: 'group/widget' }),
      token(GITHUB_ISSUER, gitlabClaims),
    ],
  },
  {
    provider: 'circleci',
    legacy: circleciProvider,
    identities: [
      {
        claims: {
          'oidc.circleci.com/org-id': CIRCLE_ORG,
          'oidc.circleci.com/project-id': CIRCLE_PROJECT,
          'oidc.circleci.com/pipeline-definition-id': CIRCLE_PIPELINE,
          'oidc.circleci.com/vcs-origin': 'github.com/acme/widget',
        },
        subjectOwnerId: CIRCLE_ORG,
        subjectId: CIRCLE_PROJECT,
      },
      {
        claims: {
          'oidc.circleci.com/org-id': CIRCLE_ORG,
          'oidc.circleci.com/project-id': CIRCLE_PROJECT,
          'oidc.circleci.com/pipeline-definition-id': CIRCLE_PIPELINE,
          'oidc.circleci.com/context-ids': [CIRCLE_CONTEXT_B],
          'oidc.circleci.com/vcs-origin': 'github.com/acme/widget',
        },
        subjectOwnerId: CIRCLE_ORG,
        subjectId: CIRCLE_PROJECT,
      },
      {
        claims: {
          'oidc.circleci.com/org-id': CIRCLE_ORG,
          'oidc.circleci.com/project-id': CIRCLE_PROJECT,
          'oidc.circleci.com/pipeline-definition-id': CIRCLE_PIPELINE,
          'oidc.circleci.com/vcs-origin': 'github.com/acme/widget',
        },
        subjectOwnerId: CIRCLE_ORG,
        subjectId: CIRCLE_PIPELINE,
      },
    ],
    tokens: [
      token(CIRCLE_ISSUER, circleClaims, { jwtId: null }),
      token(CIRCLE_ISSUER, {
        ...circleClaims,
        'oidc.circleci.com/project-id': CIRCLE_PROJECT.toUpperCase(),
      }),
      token(CIRCLE_ISSUER, {
        ...circleClaims,
        'oidc.circleci.com/context-ids': [CIRCLE_CONTEXT_A],
      }),
      token(CIRCLE_ISSUER, {
        ...circleClaims,
        'oidc.circleci.com/vcs-origin': 'github.com/acme/other',
      }),
      token(`https://oidc.circleci.com/org/${CIRCLE_PROJECT}`, circleClaims),
    ],
  },
];

/**
 * Normalizes a workload config through the workload adapter or fails the test.
 */
function normalize(provider: string, claims: unknown): NormalizedWorkloadConfig {
  const normalized =
    getWorkloadProviderAdapter(provider)?.normalizeConfig({ type: provider, claims }) ?? null;
  if (normalized === null) {
    throw new Error(`invalid ${provider} fixture`);
  }

  return normalized;
}

describe('workload provider registry', () => {
  it('lists GitHub, GitLab, CircleCI, and Vercel with labels and publish support', () => {
    expect(
      workloadProviderAdapters.map(({ id, label, supportsPublish }) => ({
        id,
        label,
        supportsPublish,
      })),
    ).toEqual([
      { id: 'github', label: 'GitHub Actions', supportsPublish: true },
      { id: 'gitlab', label: 'GitLab CI/CD', supportsPublish: true },
      { id: 'circleci', label: 'CircleCI', supportsPublish: true },
      { id: 'vercel', label: 'Vercel', supportsPublish: false },
    ]);
  });

  it('leaves the trusted publishing registry unchanged', () => {
    expect(providerAdapters.map((adapter) => adapter.id)).toEqual(['github', 'gitlab', 'circleci']);
    expect(getProviderAdapter('vercel')).toBeNull();
  });

  it('resolves adapters by id and issuer and fails closed otherwise', () => {
    expect(getWorkloadProviderAdapter('vercel')?.id).toBe('vercel');
    expect(getWorkloadProviderAdapter('github')?.id).toBe('github');
    expect(getWorkloadProviderAdapter('unknown')).toBeNull();
    expect(getWorkloadProviderAdapter(undefined)).toBeNull();

    expect(detectWorkloadProviderByIssuer(GITHUB_ISSUER)?.id).toBe('github');
    expect(detectWorkloadProviderByIssuer(GITLAB_ISSUER)?.id).toBe('gitlab');
    expect(detectWorkloadProviderByIssuer(CIRCLE_ISSUER)?.id).toBe('circleci');
    expect(detectWorkloadProviderByIssuer('https://oidc.vercel.com')?.id).toBe('vercel');
    expect(detectWorkloadProviderByIssuer('https://oidc.vercel.com/acme')?.id).toBe('vercel');
    expect(detectWorkloadProviderByIssuer('https://issuer.example.test')).toBeNull();
    expect(detectWorkloadProviderByIssuer('https://oidc.circleci.com/org/not-a-uuid')).toBeNull();
    expect(detectWorkloadProviderByIssuer('https://oidc.vercel.com.evil.example')).toBeNull();
  });

  it('delegates issuer, discovery, JWKS, and replay policy to the trusted publishing adapters', () => {
    for (const { provider, legacy } of matrix) {
      const adapter = getWorkloadProviderAdapter(provider)!;
      const issuer = issuerFor(provider);
      expect(adapter.requiresJwtId).toBe(legacy.requiresJwtId);
      expect(adapter.matchesIssuer(issuer)).toBe(true);
      expect(adapter.discoveryUrl(issuer)).toBe(legacy.discoveryUrl(issuer));
      for (const jwksUri of [
        `${issuer}/.well-known/jwks`,
        'https://evil.example/.well-known/jwks',
      ]) {
        expect(adapter.allowsJwksUri(issuer, jwksUri)).toBe(legacy.allowsJwksUri(issuer, jwksUri));
      }
    }
  });

  it('delegates session and audit metadata', () => {
    const github = token(GITHUB_ISSUER, {
      ...githubClaims,
      ref: 'refs/heads/main',
      sha: 'abc',
      run_id: '1',
    });
    expect(getWorkloadProviderAdapter('github')!.sessionMetadata(github)).toEqual(
      githubProvider.sessionMetadata(github),
    );
    expect(getWorkloadProviderAdapter('github')!.auditMetadata(github)).toEqual({
      provider: 'github',
      issuer: GITHUB_ISSUER,
      hasJti: true,
    });
    const circle = token(CIRCLE_ISSUER, circleClaims, { jwtId: null });
    expect(getWorkloadProviderAdapter('circleci')!.sessionMetadata(circle)).toEqual({
      repository: 'github.com/acme/widget',
      ref: null,
      sha: null,
      runId: null,
      runAttempt: null,
      workflowRef: CIRCLE_PIPELINE,
      environment: null,
    });
  });
});

describe('workload configuration', () => {
  it('accepts { type, claims } and rejects permissions or extra keys', () => {
    for (const { provider } of matrix) {
      const adapter = getWorkloadProviderAdapter(provider)!;
      const claims = matrix.find((entry) => entry.provider === provider)!.identities[0]!.claims;
      expect(isStrictlyValid(adapter.configSchema, { type: provider, claims })).toBe(true);
      expect(adapter.normalizeConfig({ type: provider, claims })).not.toBeNull();
      expect(
        adapter.normalizeConfig({ type: provider, claims, permissions: ['createPackage'] }),
      ).toBeNull();
      expect(adapter.normalizeConfig({ type: provider, claims, extra: true })).toBeNull();
      expect(
        adapter.normalizeConfig({ type: provider, claims: { ...claims, extra: true } }),
      ).toBeNull();
      expect(adapter.normalizeConfig({ type: 'vercel', claims })).toBeNull();
    }
  });

  it('maps GitHub and GitLab labels and leaves ids to identity resolution', () => {
    expect(
      normalize('github', {
        repository: 'acme/widget',
        workflow_ref: { file: 'release.yml' },
        environment: 'prod',
      }),
    ).toEqual({
      provider: 'github',
      claimsJson:
        '{"repository":"acme/widget","workflow_ref":{"file":"release.yml"},"environment":"prod"}',
      claims: {
        repository: 'acme/widget',
        workflow_ref: { file: 'release.yml' },
        environment: 'prod',
      },
      subjectOwnerLabel: 'acme',
      subjectLabel: 'widget',
      subjectOwnerId: null,
      subjectId: null,
    });
    expect(normalize('gitlab', { project_path: 'group/sub/widget' })).toMatchObject({
      provider: 'gitlab',
      subjectOwnerLabel: 'group',
      subjectLabel: 'sub/widget',
      subjectOwnerId: null,
      subjectId: null,
    });
  });

  it('takes CircleCI ids from the claims', () => {
    expect(normalize('circleci', matrix[2]!.identities[1]!.claims)).toMatchObject({
      provider: 'circleci',
      subjectOwnerLabel: 'acme',
      subjectLabel: 'widget',
      subjectOwnerId: CIRCLE_ORG,
      subjectId: CIRCLE_PROJECT,
    });
  });

  it('rejects invalid claims like the trusted publishing adapters', () => {
    expect(
      getWorkloadProviderAdapter('github')!.normalizeConfig({
        type: 'github',
        claims: { repository: 'acme' },
      }),
    ).toBeNull();
    expect(
      getWorkloadProviderAdapter('gitlab')!.normalizeConfig({
        type: 'gitlab',
        claims: { project_path: 'widget' },
      }),
    ).toBeNull();
    expect(
      getWorkloadProviderAdapter('circleci')!.normalizeConfig({
        type: 'circleci',
        claims: { ...matrix[2]!.identities[0]!.claims, 'oidc.circleci.com/org-id': 'not-a-uuid' },
      }),
    ).toBeNull();
    expect(getWorkloadProviderAdapter('github')!.normalizeConfig(null)).toBeNull();
  });
});

describe('canonical claims_json', () => {
  it('is byte-identical for dashboard and npm trust input of the same GitHub identity', () => {
    // Dashboard: built like the web form (fixed key insertion order, then parsed by the server).
    const dashboard = structuredClone({
      repository: 'acme/widget',
      workflow_ref: { file: 'release.yml' },
      environment: 'production',
    });
    // npm trust: the CLI may send keys in any order.
    const npmTrust = {
      environment: 'production',
      workflow_ref: { file: 'release.yml' },
      repository: 'acme/widget',
    };

    const expected =
      '{"repository":"acme/widget","workflow_ref":{"file":"release.yml"},"environment":"production"}';
    expect(canonicalizeWorkloadClaims('github', dashboard)?.claimsJson).toBe(expected);
    expect(canonicalizeWorkloadClaims('github', npmTrust)?.claimsJson).toBe(expected);
    expect(normalize('github', npmTrust).claimsJson).toBe(expected);
  });

  it('is byte-identical for dashboard and npm trust input of the same GitLab identity', () => {
    const dashboard = {
      project_path: 'group/widget',
      ci_config_ref_uri: { file: '.gitlab-ci.yml' },
      environment: 'prod',
    };
    const npmTrust = {
      environment: 'prod',
      ci_config_ref_uri: { file: '.gitlab-ci.yml' },
      project_path: 'group/widget',
    };

    const expected =
      '{"project_path":"group/widget","ci_config_ref_uri":{"file":".gitlab-ci.yml"},"environment":"prod"}';
    expect(canonicalizeWorkloadClaims('gitlab', dashboard)?.claimsJson).toBe(expected);
    expect(canonicalizeWorkloadClaims('gitlab', npmTrust)?.claimsJson).toBe(expected);
  });

  it('is byte-identical for dashboard and npm trust input of the same CircleCI identity', () => {
    const dashboard = {
      'oidc.circleci.com/org-id': CIRCLE_ORG,
      'oidc.circleci.com/project-id': CIRCLE_PROJECT,
      'oidc.circleci.com/pipeline-definition-id': CIRCLE_PIPELINE,
      'oidc.circleci.com/context-ids': [CIRCLE_CONTEXT_A, CIRCLE_CONTEXT_B],
      'oidc.circleci.com/vcs-origin': 'github.com/acme/widget',
    };
    const npmTrust = {
      'oidc.circleci.com/vcs-origin': 'github.com/acme/widget',
      'oidc.circleci.com/context-ids': [
        CIRCLE_CONTEXT_B.toUpperCase(),
        CIRCLE_CONTEXT_A,
        CIRCLE_CONTEXT_B,
      ],
      'oidc.circleci.com/pipeline-definition-id': CIRCLE_PIPELINE.toUpperCase(),
      'oidc.circleci.com/project-id': CIRCLE_PROJECT.toUpperCase(),
      'oidc.circleci.com/org-id': CIRCLE_ORG.toUpperCase(),
    };

    const expected = JSON.stringify(dashboard);
    expect(canonicalizeWorkloadClaims('circleci', dashboard)?.claimsJson).toBe(expected);
    expect(canonicalizeWorkloadClaims('circleci', npmTrust)?.claimsJson).toBe(expected);
  });

  it('is byte-identical for equal Vercel selections', () => {
    const a = canonicalizeWorkloadClaims('vercel', {
      owner_id: 'team_abc',
      project_id: 'prj_abc',
      environments: ['production', 'preview'],
      custom_environment_ids: ['env_b', 'env_a'],
    });
    const b = canonicalizeWorkloadClaims('vercel', {
      custom_environment_ids: ['env_a', 'env_b', 'env_a'],
      environments: ['preview', 'production'],
      project_id: 'prj_abc',
      owner_id: 'team_abc',
    });
    expect(a?.claimsJson).toBe(
      '{"owner_id":"team_abc","project_id":"prj_abc","environments":["preview","production"],"custom_environment_ids":["env_a","env_b"]}',
    );
    expect(b?.claimsJson).toBe(a?.claimsJson);
  });

  it('keeps GitHub and GitLab claims_json identical to stored trusted publisher rows', () => {
    for (const { provider, legacy, identities } of matrix.filter(
      (entry) => entry.provider !== 'circleci',
    )) {
      for (const { claims } of identities) {
        expect(normalize(provider, claims).claimsJson).toBe(
          legacy.normalizeConfig({ type: provider, claims })?.claimsJson,
        );
      }
    }
  });

  it('keeps CircleCI claims_json identical to stored rows with zero or one context', () => {
    for (const { claims } of matrix[2]!.identities) {
      expect(normalize('circleci', claims).claimsJson).toBe(
        circleciProvider.normalizeConfig({ type: 'circleci', claims })?.claimsJson,
      );
    }
  });

  it('is idempotent on its own output', () => {
    const inputs: Array<[string, unknown]> = [
      ...matrix.flatMap(({ provider, identities }) =>
        identities.map(({ claims }): [string, unknown] => [provider, claims]),
      ),
      [
        'circleci',
        {
          ...matrix[2]!.identities[0]!.claims,
          'oidc.circleci.com/context-ids': [CIRCLE_CONTEXT_B, CIRCLE_CONTEXT_A],
        },
      ],
      [
        'vercel',
        {
          owner_id: 'team_abc',
          project_id: 'prj_abc',
          environments: ['production', 'development'],
        },
      ],
    ];
    const decodeClaimsJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
    for (const [provider, claims] of inputs) {
      const first = canonicalizeWorkloadClaims(provider, claims);
      expect(first).not.toBeNull();
      const parsed = decodeClaimsJson(first!.claimsJson);
      expect(canonicalizeWorkloadClaims(provider, parsed)?.claimsJson).toBe(first!.claimsJson);
      expect(first!.claims).toEqual(parsed);
    }
  });

  it('distinguishes different identities', () => {
    const base = canonicalizeWorkloadClaims('github', { repository: 'acme/widget' })?.claimsJson;
    expect(
      canonicalizeWorkloadClaims('github', { repository: 'acme/widget', environment: 'production' })
        ?.claimsJson,
    ).not.toBe(base);
    expect(
      canonicalizeWorkloadClaims('github', { repository: 'Acme/widget' })?.claimsJson,
    ).not.toBe(base);
  });

  it('returns null for unknown providers and invalid claims', () => {
    expect(canonicalizeWorkloadClaims('unknown', { repository: 'acme/widget' })).toBeNull();
    expect(
      canonicalizeWorkloadClaims('github', { repository: 'acme/widget', permissions: [] }),
    ).toBeNull();
    expect(canonicalizeWorkloadClaims('github', '{"repository":"acme/widget"}')).toBeNull();
  });
});

describe('workload matching', () => {
  it('matches exactly what the trusted publishing adapters match', () => {
    let matched = 0;
    let rejected = 0;
    for (const { provider, legacy, identities, tokens } of matrix) {
      const adapter = getWorkloadProviderAdapter(provider)!;
      for (const identity of identities) {
        const normalized = legacy.normalizeConfig({ type: provider, claims: identity.claims })!;
        const legacyConfig = Object.assign({}, normalized, {
          repositoryOwnerId: identity.subjectOwnerId,
          repositoryId: identity.subjectId,
        });
        const stored: StoredWorkloadIdentity = {
          provider,
          claimsJson: normalize(provider, identity.claims).claimsJson,
          subjectOwnerId: identity.subjectOwnerId,
          subjectId: identity.subjectId,
        };

        for (const candidate of tokens) {
          const expected = legacy.matches(legacyConfig, candidate);
          expect(
            adapter.matches(stored, candidate),
            `${provider} ${stored.claimsJson} ${JSON.stringify(candidate.claims)}`,
          ).toBe(expected);
          expect(adapter.matches({ ...stored, audience: AUDIENCE }, candidate)).toBe(expected);
          if (expected) {
            matched += 1;
          } else {
            rejected += 1;
          }
        }
      }
    }

    expect(matched).toBeGreaterThan(5);
    expect(rejected).toBeGreaterThan(5);
  });

  it('matches stored legacy CircleCI rows with unsorted contexts', () => {
    const claims = {
      ...matrix[2]!.identities[0]!.claims,
      'oidc.circleci.com/context-ids': [CIRCLE_CONTEXT_B, CIRCLE_CONTEXT_A],
    };
    const stored: StoredWorkloadIdentity = {
      provider: 'circleci',
      claimsJson: JSON.stringify(claims),
      subjectOwnerId: CIRCLE_ORG,
      subjectId: CIRCLE_PROJECT,
    };
    expect(
      getWorkloadProviderAdapter('circleci')!.matches(stored, token(CIRCLE_ISSUER, circleClaims)),
    ).toBe(true);
  });

  it('rejects a stored audience the token does not carry', () => {
    const stored: StoredWorkloadIdentity = {
      provider: 'github',
      claimsJson: '{"repository":"acme/widget"}',
      subjectOwnerId: '202',
      subjectId: '101',
      audience: 'npm:other.example.com',
    };
    const github = getWorkloadProviderAdapter('github')!;
    expect(github.matches(stored, token(GITHUB_ISSUER, githubClaims))).toBe(false);
    expect(
      github.matches({ ...stored, audience: AUDIENCE }, token(GITHUB_ISSUER, githubClaims)),
    ).toBe(true);
    expect(
      github.matches(
        { ...stored, audience: AUDIENCE },
        token(GITHUB_ISSUER, githubClaims, { audience: [AUDIENCE] }),
      ),
    ).toBe(true);
  });

  it('fails closed on provider mismatches and corrupt stored claims', () => {
    const github = getWorkloadProviderAdapter('github')!;
    const stored: StoredWorkloadIdentity = {
      provider: 'github',
      claimsJson: '{"repository":"acme/widget"}',
      subjectOwnerId: '202',
      subjectId: '101',
    };
    const githubToken = token(GITHUB_ISSUER, githubClaims);
    expect(github.matches(stored, githubToken)).toBe(true);
    expect(github.matches({ ...stored, provider: 'gitlab' }, githubToken)).toBe(false);
    expect(getWorkloadProviderAdapter('gitlab')!.matches(stored, githubToken)).toBe(false);
    expect(github.matches({ ...stored, claimsJson: '{' }, githubToken)).toBe(false);
    expect(github.matches({ ...stored, claimsJson: '["acme/widget"]' }, githubToken)).toBe(false);
    expect(github.matches({ ...stored, claimsJson: '{"repository":"acme"}' }, githubToken)).toBe(
      false,
    );
  });
});

describe('identityKeyFromToken', () => {
  it('reads GitHub owner and repository ids', () => {
    const github = getWorkloadProviderAdapter('github')!;
    expect(github.identityKeyFromToken(token(GITHUB_ISSUER, githubClaims))).toEqual({
      subjectOwnerId: '202',
      subjectId: '101',
    });
    expect(
      github.identityKeyFromToken(
        token(GITHUB_ISSUER, { ...githubClaims, repository_owner_id: 202, repository_id: 101 }),
      ),
    ).toEqual({ subjectOwnerId: '202', subjectId: '101' });
    expect(
      github.identityKeyFromToken(token(GITHUB_ISSUER, { ...githubClaims, repository_id: ' ' })),
    ).toBeNull();
    expect(
      github.identityKeyFromToken(token(GITHUB_ISSUER, { ...githubClaims, repository_id: -1 })),
    ).toBeNull();
    expect(
      github.identityKeyFromToken(token(GITHUB_ISSUER, { ...githubClaims, repository_id: 1.5 })),
    ).toBeNull();
    expect(
      github.identityKeyFromToken(token(GITHUB_ISSUER, { repository: 'acme/widget' })),
    ).toBeNull();
    expect(github.identityKeyFromToken(token(GITLAB_ISSUER, githubClaims))).toBeNull();
  });

  it('reads GitLab namespace and project ids', () => {
    const gitlab = getWorkloadProviderAdapter('gitlab')!;
    expect(gitlab.identityKeyFromToken(token(GITLAB_ISSUER, gitlabClaims))).toEqual({
      subjectOwnerId: '404',
      subjectId: '303',
    });
    expect(
      gitlab.identityKeyFromToken(
        token(GITLAB_ISSUER, { ...gitlabClaims, namespace_id: 404, project_id: 303 }),
      ),
    ).toEqual({
      subjectOwnerId: '404',
      subjectId: '303',
    });
    expect(
      gitlab.identityKeyFromToken(
        token(GITLAB_ISSUER, { ...gitlabClaims, namespace_id: undefined }),
      ),
    ).toBeNull();
    expect(gitlab.identityKeyFromToken(token(GITHUB_ISSUER, gitlabClaims))).toBeNull();
  });

  it('reads the CircleCI organization from the issuer and the lowercased project id', () => {
    const circleci = getWorkloadProviderAdapter('circleci')!;
    expect(circleci.identityKeyFromToken(token(CIRCLE_ISSUER, circleClaims))).toEqual({
      subjectOwnerId: CIRCLE_ORG,
      subjectId: CIRCLE_PROJECT,
    });
    expect(
      circleci.identityKeyFromToken(
        token(CIRCLE_ISSUER, {
          ...circleClaims,
          'oidc.circleci.com/project-id': CIRCLE_PROJECT.toUpperCase(),
        }),
      ),
    ).toEqual({ subjectOwnerId: CIRCLE_ORG, subjectId: CIRCLE_PROJECT });
    expect(
      circleci.identityKeyFromToken(
        token(CIRCLE_ISSUER, { ...circleClaims, 'oidc.circleci.com/project-id': undefined }),
      ),
    ).toBeNull();
    expect(
      circleci.identityKeyFromToken(
        token('https://oidc.circleci.com/org/not-a-uuid', circleClaims),
      ),
    ).toBeNull();
  });

  it('agrees with the identity a matching workload stores', () => {
    for (const { provider, identities, tokens } of matrix) {
      const adapter = getWorkloadProviderAdapter(provider)!;
      for (const identity of identities) {
        const stored: StoredWorkloadIdentity = {
          provider,
          claimsJson: normalize(provider, identity.claims).claimsJson,
          subjectOwnerId: identity.subjectOwnerId,
          subjectId: identity.subjectId,
        };
        for (const candidate of tokens.filter((item) => adapter.matches(stored, item))) {
          expect(adapter.identityKeyFromToken(candidate)).toEqual({
            subjectOwnerId: identity.subjectOwnerId,
            subjectId: identity.subjectId,
          });
        }
      }
    }
  });
});

describe('npm grant actions', () => {
  it('defaults publish grants to publish and stage', () => {
    expect(DEFAULT_PUBLISH_GRANT_ACTIONS).toEqual({
      allowPublish: true,
      allowStage: true,
      allowDistTag: false,
    });
    expect(Object.isFrozen(DEFAULT_PUBLISH_GRANT_ACTIONS)).toBe(true);
    expect(npmPermissionsFromGrantActions(DEFAULT_PUBLISH_GRANT_ACTIONS)).toEqual([
      'createPackage',
      'createStagedPackage',
    ]);
  });

  it('round-trips every permission subset in npm order', () => {
    const all = TrustedPublisherPermissionSchema.literals;
    for (let mask = 0; mask < 1 << all.length; mask += 1) {
      const subset = all.filter((_, index) => (mask & (1 << index)) !== 0);
      const reversed = EffectArray.reverse(subset);
      const actions = grantActionsFromNpmPermissions(reversed);
      expect(npmPermissionsFromGrantActions(actions)).toEqual(subset);
      expect(grantActionsFromNpmPermissions(npmPermissionsFromGrantActions(actions))).toEqual(
        actions,
      );
    }
  });

  it('maps each permission to its flag', () => {
    expect(grantActionsFromNpmPermissions(['createPackage'])).toEqual({
      allowPublish: true,
      allowStage: false,
      allowDistTag: false,
    });
    expect(grantActionsFromNpmPermissions(['createStagedPackage'])).toEqual({
      allowPublish: false,
      allowStage: true,
      allowDistTag: false,
    });
    expect(grantActionsFromNpmPermissions(['manageDistTags'])).toEqual({
      allowPublish: false,
      allowStage: false,
      allowDistTag: true,
    });
    expect(grantActionsFromNpmPermissions([])).toEqual({
      allowPublish: false,
      allowStage: false,
      allowDistTag: false,
    });
  });
});

/**
 * Name expression from the workloads migration (`20261028100000_workloads.sql`).
 */
const MIGRATION_NAME_SQL = `substr(
  CASE provider WHEN 'github' THEN 'GitHub ' WHEN 'gitlab' THEN 'GitLab ' ELSE 'CircleCI ' END
    || coalesce(repository_owner || '/' || repository_name, repository_id)
    || coalesce(' · ' || workflow_filename, '')
    || coalesce(' · ' || environment, ''),
  1,
  100
)`;

describe('defaultWorkloadName', () => {
  /**
   * Copy of `DEFAULT_NAME_FIXTURES` in `packages/db/src/test/workloads-migration.spec.ts`, with the
   * normalized configs that must produce each name.
   */
  const migrationFixtures: Array<{
    key: string;
    name: string;
    config: () => NormalizedWorkloadConfig;
  }> = [
    {
      key: 'githubWorkflowEnvironment',
      name: 'GitHub acme/widget · release.yml · production',
      config: () =>
        normalize('github', {
          repository: 'acme/widget',
          workflow_ref: { file: 'release.yml' },
          environment: 'production',
        }),
    },
    {
      key: 'gitlabWorkflow',
      name: 'GitLab group/sub/project · .gitlab-ci.yml',
      config: () =>
        normalize('gitlab', {
          project_path: 'group/sub/project',
          ci_config_ref_uri: { file: '.gitlab-ci.yml' },
        }),
    },
    {
      key: 'circleciRepository',
      name: 'CircleCI acme/widget',
      config: () => normalize('circleci', matrix[2]!.identities[0]!.claims),
    },
    {
      key: 'githubNoLabels',
      name: 'GitHub 9001',
      config: () => ({
        ...normalize('github', { repository: 'acme/widget' }),
        subjectOwnerLabel: null,
        subjectLabel: null,
        subjectOwnerId: '1',
        subjectId: '9001',
      }),
    },
    {
      key: 'githubBare',
      name: 'GitHub acme/bare',
      config: () => normalize('github', { repository: 'acme/bare' }),
    },
    {
      key: 'githubNameOnly',
      name: 'GitHub widget',
      config: () => ({
        ...normalize('github', { repository: 'acme/widget' }),
        subjectOwnerLabel: null,
        subjectLabel: 'widget',
      }),
    },
  ];

  it('produces the workloads migration fixture names', () => {
    for (const fixture of migrationFixtures) {
      expect(defaultWorkloadName(fixture.config())).toBe(fixture.name);
    }

    // GitLab labels as the migration fixture seeds them (`group/sub` + `project`) give the same
    // name.
    expect(
      defaultWorkloadName({
        ...migrationFixtures[1]!.config(),
        subjectOwnerLabel: 'group/sub',
        subjectLabel: 'project',
      }),
    ).toBe('GitLab group/sub/project · .gitlab-ci.yml');
  });

  it('stays in sync with the fixtures in the db migration spec', () => {
    const migrationSpec = new URL('../../db/src/test/workloads-migration.spec.ts', import.meta.url);
    if (!existsSync(migrationSpec)) {
      return;
    }

    const source = readFileSync(migrationSpec, 'utf8');
    const block = /const DEFAULT_NAME_FIXTURES = \{([\s\S]*?)\} as const;/.exec(source)?.[1];
    expect(block).toBeDefined();
    const shared = Object.fromEntries(
      [...block!.matchAll(/(\w+): '([^']*)'/g)].map((match) => [match[1], match[2]]),
    );
    expect(shared).toEqual(
      Object.fromEntries(migrationFixtures.map((fixture) => [fixture.key, fixture.name])),
    );
  });

  /**
   * Shared fixtures (also used by the workloads migration spec).
   */
  const fixtures: Array<{ provider: OidcProviderId; claims: OidcClaims; name: string }> = [
    {
      provider: 'github',
      claims: {
        repository: 'acme/widget',
        workflow_ref: { file: 'release.yml' },
        environment: 'production',
      },
      name: 'GitHub acme/widget · release.yml · production',
    },
    { provider: 'github', claims: { repository: 'acme/widget' }, name: 'GitHub acme/widget' },
    {
      provider: 'github',
      claims: {
        repository: 'acme/widget',
        workflow_ref: 'acme/widget/.github/workflows/a.yml@refs/heads/main',
      },
      name: 'GitHub acme/widget',
    },
    {
      provider: 'github',
      claims: { repository: 'acme/widget', environment: 'staging' },
      name: 'GitHub acme/widget · staging',
    },
    {
      provider: 'gitlab',
      claims: { project_path: 'group/sub/widget', ci_config_ref_uri: { file: '.gitlab-ci.yml' } },
      name: 'GitLab group/sub/widget · .gitlab-ci.yml',
    },
    {
      provider: 'circleci',
      claims: matrix[2]!.identities[1]!.claims,
      name: 'CircleCI acme/widget',
    },
    {
      provider: 'github',
      claims: {
        repository: `acme/${'r'.repeat(90)}`,
        workflow_ref: { file: 'release.yml' },
        environment: 'production',
      },
      name: `GitHub acme/${'r'.repeat(90)} · `.slice(0, 100),
    },
  ];

  it('builds the documented names', () => {
    for (const fixture of fixtures) {
      expect(defaultWorkloadName(normalize(fixture.provider, fixture.claims))).toBe(fixture.name);
    }
  });

  it('equals the migration SQL for trusted publisher rows', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE npm_trusted_publishers (
      provider TEXT, repository_owner TEXT, repository_name TEXT, repository_id TEXT,
      workflow_filename TEXT, environment TEXT)`);
    const insert = db.prepare('INSERT INTO npm_trusted_publishers VALUES (?, ?, ?, ?, ?, ?)');
    const select = db.prepare(`SELECT ${MIGRATION_NAME_SQL} AS name FROM npm_trusted_publishers`);
    const unicode = { repository: 'acme/widget', environment: 'prødüction-😀' };
    for (const { provider, claims } of [
      ...fixtures,
      { provider: 'github' as const, claims: unicode },
    ]) {
      const legacy = getProviderAdapter(provider)!.normalizeConfig({ type: provider, claims })!;
      db.exec('DELETE FROM npm_trusted_publishers');
      insert.run(
        provider,
        legacy.repositoryOwner,
        legacy.repositoryName,
        legacy.repositoryId ?? 'resolved-id',
        legacy.workflowFilename,
        legacy.environment,
      );
      const row = Schema.decodeUnknownSync(
        Schema.Struct({
          /**
           * Default workload name computed by the SQLite migration expression.
           */
          name: Schema.String,
        }),
      )(select.get());
      expect(defaultWorkloadName(normalize(provider, claims))).toBe(row.name);
    }

    db.close();
  });

  it('truncates to 100 code points like SQLite substr', () => {
    const name = defaultWorkloadName(
      normalize('github', { repository: 'acme/widget', environment: '😀'.repeat(120) }),
    );
    expect(Array.from(name)).toHaveLength(100);
    expect(name.startsWith('GitHub acme/widget · 😀')).toBe(true);
  });

  it('names Vercel workloads by labels or project id and environments', () => {
    const vercel = normalize('vercel', {
      owner_id: 'team_abc',
      project_id: 'prj_abc',
      environments: ['production', 'preview'],
      custom_environment_ids: ['env_staging'],
    });
    expect(defaultWorkloadName(vercel)).toBe('Vercel prj_abc · preview, production, env_staging');
    expect(defaultWorkloadName({ ...vercel, subjectOwnerLabel: 'acme', subjectLabel: 'web' })).toBe(
      'Vercel acme/web · preview, production, env_staging',
    );
    expect(defaultWorkloadName({ ...vercel, subjectLabel: 'web' })).toBe(
      'Vercel web · preview, production, env_staging',
    );
  });

  it('falls back to the provider name without labels or ids', () => {
    expect(
      defaultWorkloadName({
        provider: 'github',
        claimsJson: '{}',
        claims: {},
        subjectOwnerLabel: null,
        subjectLabel: null,
        subjectOwnerId: null,
        subjectId: null,
      }),
    ).toBe('GitHub');
  });
});
