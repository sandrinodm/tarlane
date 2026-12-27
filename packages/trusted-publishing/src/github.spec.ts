import { describe, expect, it } from 'vite-plus/test';

import type {
  NormalizedTrustedPublisherConfig,
  OidcClaims,
  VerifiedProviderClaims,
} from './types.ts';

import {
  GitHubConfigCreateSchema,
  GitHubConfigSchema,
  GitHubWorkflowRefSchema,
  githubProvider,
} from './github.ts';
import { isStrictlyValid } from './schema.ts';

const githubIssuer = 'https://token.actions.githubusercontent.com';

describe('GitHub OIDC provider adapter', () => {
  it('defines strict trusted publisher schemas', () => {
    expect(
      isStrictlyValid(
        GitHubWorkflowRefSchema,
        'tarlane-dev/registry/.github/workflows/publish.yml@main',
      ),
    ).toBe(true);
    expect(isStrictlyValid(GitHubWorkflowRefSchema, { file: 'publish.yml' })).toBe(true);
    expect(isStrictlyValid(GitHubWorkflowRefSchema, { file: 'publish.yml', extra: true })).toBe(
      false,
    );

    expect(
      isStrictlyValid(GitHubConfigCreateSchema, {
        type: 'github',
        claims: {
          repository: 'tarlane-dev/registry',
          workflow_ref: { file: 'publish.yml' },
          environment: 'production',
        },
      }),
    ).toBe(true);
    expect(
      isStrictlyValid(GitHubConfigCreateSchema, {
        type: 'github',
        claims: { repository: 'tarlane-dev/registry' },
        extra: true,
      }),
    ).toBe(false);
    expect(
      isStrictlyValid(GitHubConfigSchema, {
        id: 'tp_0123456789ABCDefghiJK',
        type: 'github',
        claims: { repository: 'tarlane-dev/registry' },
      }),
    ).toBe(true);
    expect(
      isStrictlyValid(GitHubConfigSchema, {
        id: '3b241101-e2bb-4255-8caf-4136c566a962',
        type: 'github',
        claims: { repository: 'tarlane-dev/registry' },
      }),
    ).toBe(true);
    expect(
      isStrictlyValid(GitHubConfigSchema, {
        id: 'not-a-valid-id',
        type: 'github',
        claims: { repository: 'tarlane-dev/registry' },
      }),
    ).toBe(false);
    expect(
      githubProvider.configFromClaims('3b241101-e2bb-4255-8caf-4136c566a962', {
        repository: 'tarlane-dev/registry',
        workflow_ref: { file: 'publish.yml' },
        environment: 'production',
      }),
    ).toEqual({
      id: '3b241101-e2bb-4255-8caf-4136c566a962',
      type: 'github',
      claims: {
        repository: 'tarlane-dev/registry',
        workflow_ref: { file: 'publish.yml' },
        environment: 'production',
      },
    });
  });

  it('exposes issuer discovery and JWKS origin policy for GitHub Actions', () => {
    expect(githubProvider.id).toBe('github');
    expect(githubProvider.requiresJwtId).toBe(true);
    expect(githubProvider.matchesIssuer(githubIssuer)).toBe(true);
    expect(githubProvider.matchesIssuer('https://github.com')).toBe(false);
    expect(githubProvider.discoveryUrl(githubIssuer)).toBe(
      `${githubIssuer}/.well-known/openid-configuration`,
    );
    expect(githubProvider.discoveryUrl('https://issuer.example.test')).toBeNull();
    expect(githubProvider.allowsJwksUri(githubIssuer, `${githubIssuer}/.well-known/jwks`)).toBe(
      true,
    );
    expect(
      githubProvider.allowsJwksUri(githubIssuer, 'https://keys.example.test/.well-known/jwks'),
    ).toBe(false);
    expect(githubProvider.allowsJwksUri(githubIssuer, 'not a url')).toBe(false);
  });

  it('normalizes valid GitHub trusted publisher configs', () => {
    expect(
      githubProvider.normalizeConfig({
        type: 'github',
        claims: {
          repository: 'tarlane-dev/registry',
          workflow_ref: { file: 'publish.yml' },
          environment: 'production',
        },
      }),
    ).toEqual({
      provider: 'github',
      claimsJson:
        '{"repository":"tarlane-dev/registry","workflow_ref":{"file":"publish.yml"},"environment":"production"}',
      claims: {
        repository: 'tarlane-dev/registry',
        workflow_ref: { file: 'publish.yml' },
        environment: 'production',
      },
      repositoryOwner: 'tarlane-dev',
      repositoryName: 'registry',
      workflowFilename: 'publish.yml',
      workflowRef: null,
      environment: 'production',
    });

    expect(
      githubProvider.normalizeConfig({
        type: 'github',
        claims: {
          repository: 'tarlane-dev/registry',
          workflow_ref: 'tarlane-dev/registry/.github/workflows/publish.yml@refs/heads/main',
        },
      }),
    ).toMatchObject({
      workflowFilename: null,
      workflowRef: 'tarlane-dev/registry/.github/workflows/publish.yml@refs/heads/main',
      environment: null,
    });
  });

  it('rejects invalid GitHub trusted publisher configs during normalization', () => {
    expect(
      githubProvider.normalizeConfig({
        type: 'gitlab',
        claims: { repository: 'tarlane-dev/registry' },
      }),
    ).toBeNull();
    expect(
      githubProvider.normalizeConfig({ type: 'github', claims: { repository: 'tarlane-dev' } }),
    ).toBeNull();
    expect(
      githubProvider.normalizeConfig({ type: 'github', claims: { repository: 'tarlane-dev/' } }),
    ).toBeNull();
    expect(
      githubProvider.normalizeConfig({
        type: 'github',
        claims: { repository: 'tarlane-dev/registry', workflow_ref: '' },
      }),
    ).toBeNull();
    expect(
      githubProvider.normalizeConfig({
        type: 'github',
        claims: { repository: 'tarlane-dev/registry', workflow_ref: { file: '' } },
      }),
    ).toBeNull();
  });

  it('builds response configs from stored claims', () => {
    const claims = { repository: 'tarlane-dev/registry' };
    expect(githubProvider.configFromClaims('publisher-id', claims)).toEqual({
      id: 'publisher-id',
      type: 'github',
      claims,
    });
  });

  it('matches repository workflow and environment claims', () => {
    const config = normalizedGitHubConfig({
      repository: 'tarlane-dev/registry',
      workflow_ref: { file: 'publish.yml' },
      environment: 'production',
    });
    expect(
      githubProvider.matches(
        config,
        githubToken({
          repository: 'tarlane-dev/registry',
          repository_id: '123',
          repository_owner_id: '456',
          workflow_ref: 'tarlane-dev/registry/.github/workflows/publish.yml@refs/heads/main',
          environment: 'production',
        }),
      ),
    ).toBe(true);
    expect(
      githubProvider.matches(
        config,
        githubToken({
          repository: 'tarlane-dev/registry',
          repository_id: '123',
          repository_owner_id: '456',
          workflow_ref: 'tarlane-dev/registry/workflows/publish.yml@refs/heads/main',
          environment: 'production',
        }),
      ),
    ).toBe(false);
  });

  it('matches GitHub repository identity by immutable ids', () => {
    const config = Object.assign(
      normalizedGitHubConfig({
        repository: 'tarlane-dev/registry',
        workflow_ref: { file: 'publish.yml' },
      }),
      { repositoryId: '123', repositoryOwnerId: '456' },
    );
    expect(
      githubProvider.matches(
        config,
        githubToken({
          repository: 'tarlane-dev/registry',
          repository_id: '999',
          repository_owner_id: '456',
          workflow_ref: 'tarlane-dev/registry/.github/workflows/publish.yml@refs/heads/main',
        }),
      ),
    ).toBe(false);
  });

  it('does not match GitHub workflow file selectors by substring', () => {
    const config = Object.assign(
      normalizedGitHubConfig({
        repository: 'tarlane-dev/registry',
        workflow_ref: { file: 'publish.yml' },
      }),
      { repositoryId: '123', repositoryOwnerId: '456' },
    );
    expect(
      githubProvider.matches(
        config,
        githubToken({
          repository: 'tarlane-dev/registry',
          repository_id: '123',
          repository_owner_id: '456',
          workflow_ref: 'tarlane-dev/registry/.github/workflows/evil-publish.yml@refs/heads/main',
        }),
      ),
    ).toBe(false);
    expect(
      githubProvider.matches(
        config,
        githubToken({
          repository: 'tarlane-dev/registry',
          repository_id: '123',
          repository_owner_id: '456',
          workflow_ref: 'tarlane-dev/registry/workflows/publish.yml@refs/heads/main',
        }),
      ),
    ).toBe(false);
  });

  it('allows delimiters in GitHub workflow refs after extracting the file selector', () => {
    const config = normalizedGitHubConfig({
      repository: 'tarlane-dev/registry',
      workflow_ref: { file: 'publish.yml' },
    });
    expect(
      githubProvider.matches(
        config,
        githubToken({
          repository: 'tarlane-dev/registry',
          workflow_ref:
            'tarlane-dev/registry/.github/workflows/publish.yml@refs/heads/release@2026#candidate',
        }),
      ),
    ).toBe(true);
    expect(
      githubProvider.matches(
        config,
        githubToken({
          repository: 'tarlane-dev/registry',
          workflow_ref:
            'tarlane-dev/registry/.github/workflows/publish.yml@0123456789abcdef0123456789abcdef01234567',
        }),
      ),
    ).toBe(true);
  });

  it('rejects sibling GitHub workflow files whose names start with <file>@', () => {
    const config = normalizedGitHubConfig({
      repository: 'tarlane-dev/registry',
      workflow_ref: { file: 'publish.yml' },
    });
    for (const workflowRef of [
      'tarlane-dev/registry/.github/workflows/publish.yml@other.yml@refs/heads/main',
      'tarlane-dev/registry/.github/workflows/publish.yml@0123456789abcdef0123456789abcdef01234567@refs/heads/main',
      'tarlane-dev/registry/.github/workflows/publish.yml@refs/',
    ]) {
      expect(
        githubProvider.matches(
          config,
          githubToken({
            repository: 'tarlane-dev/registry',
            workflow_ref: workflowRef,
          }),
        ),
      ).toBe(false);
    }
  });

  it('rejects delimiters inside configured GitHub workflow file selectors', () => {
    for (const file of ['publish@next.yml', 'publish#next.yml']) {
      expect(
        githubProvider.matches(
          {
            ...normalizedGitHubConfig({ repository: 'tarlane-dev/registry' }),
            claims: { repository: 'tarlane-dev/registry', workflow_ref: { file } },
          },
          githubToken({
            repository: 'tarlane-dev/registry',
            workflow_ref: `tarlane-dev/registry/.github/workflows/${file}@refs/heads/main`,
          }),
        ),
      ).toBe(false);
    }
  });

  it('fails closed when required GitHub match claims differ', () => {
    const config = normalizedGitHubConfig({
      repository: 'tarlane-dev/registry',
      workflow_ref: 'tarlane-dev/registry/.github/workflows/publish.yml@refs/heads/main',
      environment: 'production',
    });
    expect(
      githubProvider.matches(
        config,
        githubToken(
          {
            repository: 'tarlane-dev/registry',
            workflow_ref: 'tarlane-dev/registry/.github/workflows/publish.yml@refs/heads/main',
            environment: 'production',
          },
          { issuer: 'https://issuer.example.test' },
        ),
      ),
    ).toBe(false);
    expect(
      githubProvider.matches(
        config,
        githubToken({
          repository: 'tarlane-dev/other',
          workflow_ref: 'tarlane-dev/registry/.github/workflows/publish.yml@refs/heads/main',
          environment: 'production',
        }),
      ),
    ).toBe(false);
    expect(
      githubProvider.matches(
        config,
        githubToken({
          repository: 'tarlane-dev/registry',
          workflow_ref: 'tarlane-dev/registry/.github/workflows/other.yml@refs/heads/main',
          environment: 'production',
        }),
      ),
    ).toBe(false);
    expect(
      githubProvider.matches(
        config,
        githubToken({
          repository: 'tarlane-dev/registry',
          workflow_ref: 'tarlane-dev/registry/.github/workflows/publish.yml@refs/heads/main',
        }),
      ),
    ).toBe(false);
  });

  it('treats omitted workflow and environment selectors as wildcards', () => {
    expect(
      githubProvider.matches(
        normalizedGitHubConfig({ repository: 'tarlane-dev/registry' }),
        githubToken({
          repository: 'tarlane-dev/registry',
          workflow_ref: 'tarlane-dev/registry/.github/workflows/anything.yml@refs/heads/main',
        }),
      ),
    ).toBe(true);
  });

  it('rejects malformed workflow selector values at match time', () => {
    const config = {
      ...normalizedGitHubConfig({ repository: 'tarlane-dev/registry' }),
      claims: { repository: 'tarlane-dev/registry', workflow_ref: { file: '' } },
    };
    expect(
      githubProvider.matches(
        config,
        githubToken({
          repository: 'tarlane-dev/registry',
          workflow_ref: 'tarlane-dev/registry/.github/workflows/publish.yml@refs/heads/main',
        }),
      ),
    ).toBe(false);
    expect(
      githubProvider.matches(
        {
          ...config,
          claims: { repository: 'tarlane-dev/registry', workflow_ref: { file: 'publish.yml' } },
        },
        githubToken({
          repository: 'tarlane-dev/registry',
          workflow_ref: 42,
        }),
      ),
    ).toBe(false);
  });

  it('extracts safe session and audit metadata', () => {
    const token = githubToken({
      repository: 'tarlane-dev/registry',
      ref: 'refs/heads/main',
      sha: 'abc123',
      run_id: '1001',
      run_attempt: '2',
      workflow_ref: 'tarlane-dev/registry/.github/workflows/publish.yml@refs/heads/main',
      environment: 'production',
    });
    expect(githubProvider.sessionMetadata(token)).toEqual({
      repository: 'tarlane-dev/registry',
      ref: 'refs/heads/main',
      sha: 'abc123',
      runId: '1001',
      runAttempt: '2',
      workflowRef: 'tarlane-dev/registry/.github/workflows/publish.yml@refs/heads/main',
      environment: 'production',
    });
    expect(githubProvider.auditMetadata(token)).toEqual({
      provider: 'github',
      issuer: githubIssuer,
      hasJti: true,
    });
    expect(githubProvider.auditMetadata(githubToken({}, { jwtId: null }))).toEqual({
      provider: 'github',
      issuer: githubIssuer,
      hasJti: false,
    });
  });

  it('coerces missing or non-string GitHub session metadata to empty values', () => {
    expect(githubProvider.sessionMetadata(githubToken({ repository: 42, ref: 42 }))).toEqual({
      repository: '',
      ref: null,
      sha: null,
      runId: null,
      runAttempt: null,
      workflowRef: null,
      environment: null,
    });
  });
});

function normalizedGitHubConfig(claims: OidcClaims): NormalizedTrustedPublisherConfig {
  const config = githubProvider.normalizeConfig({ type: 'github', claims });
  expect(config).not.toBeNull();

  return Object.assign(config!, { repositoryId: '123', repositoryOwnerId: '456' });
}

function githubToken(
  claims: OidcClaims,
  overrides: Partial<VerifiedProviderClaims> = {},
): VerifiedProviderClaims {
  return {
    issuer: githubIssuer,
    subject: 'repo:tarlane-dev/registry',
    audience: 'npm:registry.npmjs.org',
    expiresAt: 1_900_000_300,
    issuedAt: null,
    notBefore: null,
    jwtId: 'jwt-id',
    claims: { repository_id: '123', repository_owner_id: '456', ...claims },
    ...overrides,
  };
}
