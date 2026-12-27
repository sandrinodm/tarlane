import { describe, expect, it } from 'vite-plus/test';

import type {
  NormalizedTrustedPublisherConfig,
  OidcClaims,
  VerifiedProviderClaims,
} from './types.ts';

import {
  GitLabConfigCreateSchema,
  GitLabConfigRefSchema,
  GitLabConfigSchema,
  gitlabProvider,
} from './gitlab.ts';
import { isStrictlyValid } from './schema.ts';

const gitlabIssuer = 'https://gitlab.com';

describe('GitLab OIDC provider adapter', () => {
  it('defines strict trusted publisher schemas', () => {
    expect(
      isStrictlyValid(
        GitLabConfigRefSchema,
        'https://gitlab.com/tarlane/registry//.gitlab-ci.yml@main',
      ),
    ).toBe(true);
    expect(isStrictlyValid(GitLabConfigRefSchema, { file: '.gitlab-ci.yml' })).toBe(true);
    expect(isStrictlyValid(GitLabConfigRefSchema, { file: '.gitlab-ci.yml', extra: true })).toBe(
      false,
    );

    expect(
      isStrictlyValid(GitLabConfigCreateSchema, {
        type: 'gitlab',
        claims: {
          project_path: 'tarlane/platform/registry',
          ci_config_ref_uri: { file: '.gitlab-ci.yml' },
          environment: 'release',
        },
      }),
    ).toBe(true);
    expect(
      isStrictlyValid(GitLabConfigCreateSchema, {
        type: 'gitlab',
        claims: { project_path: 'tarlane/registry' },
        extra: true,
      }),
    ).toBe(false);
    expect(
      isStrictlyValid(GitLabConfigSchema, {
        id: 'tp_0123456789ABCDefghiJK',
        type: 'gitlab',
        claims: { project_path: 'tarlane/registry' },
      }),
    ).toBe(true);
    expect(
      isStrictlyValid(GitLabConfigSchema, {
        id: '3b241101-e2bb-4255-8caf-4136c566a962',
        type: 'gitlab',
        claims: { project_path: 'tarlane/registry' },
      }),
    ).toBe(true);
    expect(
      isStrictlyValid(GitLabConfigSchema, {
        id: 'not-a-valid-id',
        type: 'gitlab',
        claims: { project_path: 'tarlane/registry' },
      }),
    ).toBe(false);
    expect(
      gitlabProvider.configFromClaims('3b241101-e2bb-4255-8caf-4136c566a962', {
        project_path: 'tarlane/platform/registry',
        ci_config_ref_uri: { file: '.gitlab-ci.yml' },
        environment: 'release',
      }),
    ).toEqual({
      id: '3b241101-e2bb-4255-8caf-4136c566a962',
      type: 'gitlab',
      claims: {
        project_path: 'tarlane/platform/registry',
        ci_config_ref_uri: { file: '.gitlab-ci.yml' },
        environment: 'release',
      },
    });
  });

  it('exposes issuer discovery and JWKS origin policy for GitLab', () => {
    expect(gitlabProvider.id).toBe('gitlab');
    expect(gitlabProvider.requiresJwtId).toBe(true);
    expect(gitlabProvider.matchesIssuer(gitlabIssuer)).toBe(true);
    expect(gitlabProvider.matchesIssuer('https://gitlab.example.test')).toBe(false);
    expect(gitlabProvider.discoveryUrl(gitlabIssuer)).toBe(
      `${gitlabIssuer}/.well-known/openid-configuration`,
    );
    expect(gitlabProvider.discoveryUrl('https://gitlab.example.test')).toBeNull();
    expect(gitlabProvider.allowsJwksUri(gitlabIssuer, `${gitlabIssuer}/oauth/discovery/keys`)).toBe(
      true,
    );
    expect(
      gitlabProvider.allowsJwksUri(gitlabIssuer, 'https://keys.example.test/oauth/discovery/keys'),
    ).toBe(false);
    expect(gitlabProvider.allowsJwksUri(gitlabIssuer, 'not a url')).toBe(false);
  });

  it('normalizes nested GitLab project paths and CI config selectors', () => {
    expect(
      gitlabProvider.normalizeConfig({
        type: 'gitlab',
        claims: {
          project_path: 'tarlane/platform/registry',
          ci_config_ref_uri: { file: '.gitlab-ci.yml' },
          environment: 'release',
        },
      }),
    ).toEqual({
      provider: 'gitlab',
      claimsJson:
        '{"project_path":"tarlane/platform/registry","ci_config_ref_uri":{"file":".gitlab-ci.yml"},"environment":"release"}',
      claims: {
        project_path: 'tarlane/platform/registry',
        ci_config_ref_uri: { file: '.gitlab-ci.yml' },
        environment: 'release',
      },
      repositoryOwner: 'tarlane',
      repositoryName: 'platform/registry',
      workflowFilename: '.gitlab-ci.yml',
      workflowRef: null,
      environment: 'release',
    });

    expect(
      gitlabProvider.normalizeConfig({
        type: 'gitlab',
        claims: {
          project_path: 'tarlane/registry',
          ci_config_ref_uri: 'https://gitlab.com/tarlane/registry//.gitlab-ci.yml@refs/heads/main',
        },
      }),
    ).toMatchObject({
      workflowFilename: null,
      workflowRef: 'https://gitlab.com/tarlane/registry//.gitlab-ci.yml@refs/heads/main',
      environment: null,
    });
  });

  it('rejects invalid GitLab trusted publisher configs during normalization', () => {
    expect(
      gitlabProvider.normalizeConfig({
        type: 'github',
        claims: { project_path: 'tarlane/registry' },
      }),
    ).toBeNull();
    expect(
      gitlabProvider.normalizeConfig({ type: 'gitlab', claims: { project_path: 'tarlane' } }),
    ).toBeNull();
    expect(
      gitlabProvider.normalizeConfig({ type: 'gitlab', claims: { project_path: 'tarlane/' } }),
    ).toBeNull();
    expect(
      gitlabProvider.normalizeConfig({
        type: 'gitlab',
        claims: { project_path: 'tarlane/registry', ci_config_ref_uri: '' },
      }),
    ).toBeNull();
    expect(
      gitlabProvider.normalizeConfig({
        type: 'gitlab',
        claims: { project_path: 'tarlane/registry', ci_config_ref_uri: { file: '' } },
      }),
    ).toBeNull();
  });

  it('builds response configs from stored claims', () => {
    const claims = { project_path: 'tarlane/registry' };
    expect(gitlabProvider.configFromClaims('publisher-id', claims)).toEqual({
      id: 'publisher-id',
      type: 'gitlab',
      claims,
    });
  });

  it('matches project path CI config file and environment claims', () => {
    const config = normalizedGitLabConfig({
      project_path: 'tarlane/platform/registry',
      ci_config_ref_uri: { file: '.gitlab-ci.yml' },
      environment: 'release',
    });
    expect(
      gitlabProvider.matches(
        config,
        gitlabToken({
          project_path: 'tarlane/platform/registry',
          project_id: '123',
          namespace_id: '456',
          ci_config_ref_uri:
            'https://gitlab.com/tarlane/platform/registry//.gitlab-ci.yml@refs/heads/main',
          environment: 'release',
        }),
      ),
    ).toBe(true);
  });

  it('matches GitLab project identity by immutable ids', () => {
    const config = Object.assign(
      normalizedGitLabConfig({
        project_path: 'tarlane/platform/registry',
        ci_config_ref_uri: { file: '.gitlab-ci.yml' },
      }),
      { repositoryId: '123', repositoryOwnerId: '456' },
    );
    expect(
      gitlabProvider.matches(
        config,
        gitlabToken({
          project_path: 'tarlane/platform/registry',
          project_id: '999',
          namespace_id: '456',
          ci_config_ref_uri:
            'https://gitlab.com/tarlane/platform/registry//.gitlab-ci.yml@refs/heads/main',
        }),
      ),
    ).toBe(false);
  });

  it('does not truncate GitLab CI config file selectors at delimiters inside the path', () => {
    const config = Object.assign(
      normalizedGitLabConfig({
        project_path: 'tarlane/registry',
        ci_config_ref_uri: { file: 'ci/publish.yml' },
      }),
      { repositoryId: '123', repositoryOwnerId: '456' },
    );
    expect(
      gitlabProvider.matches(
        config,
        gitlabToken({
          project_path: 'tarlane/registry',
          project_id: '123',
          namespace_id: '456',
          ci_config_ref_uri:
            'https://gitlab.com/tarlane/registry//ci/publish@backup.yml@refs/heads/main',
        }),
      ),
    ).toBe(false);
    expect(
      gitlabProvider.matches(
        config,
        gitlabToken({
          project_path: 'tarlane/registry',
          project_id: '123',
          namespace_id: '456',
          ci_config_ref_uri:
            'https://gitlab.com/tarlane/registry//ci/publish#backup.yml#refs/heads/main',
        }),
      ),
    ).toBe(false);
  });

  it('allows delimiters in GitLab refs after extracting the file selector', () => {
    for (const ciConfigRefUri of [
      'https://gitlab.com/tarlane/registry//ci/publish.yml@refs/heads/release@2026#candidate',
      'https://gitlab.com/tarlane/registry//ci/publish.yml#refs/heads/release@2026#candidate',
      'gitlab.com/tarlane/registry//ci/publish.yml@0123456789abcdef0123456789abcdef01234567',
    ]) {
      expect(
        gitlabProvider.matches(
          normalizedGitLabConfig({
            project_path: 'tarlane/registry',
            ci_config_ref_uri: { file: 'ci/publish.yml' },
          }),
          gitlabToken({
            project_path: 'tarlane/registry',
            ci_config_ref_uri: ciConfigRefUri,
          }),
        ),
      ).toBe(true);
    }
  });

  it('rejects sibling GitLab CI files whose paths start with <file>@ or <file>#', () => {
    const config = normalizedGitLabConfig({
      project_path: 'tarlane/registry',
      ci_config_ref_uri: { file: '.gitlab-ci.yml' },
    });
    for (const ciConfigRefUri of [
      'gitlab.com/tarlane/registry//.gitlab-ci.yml@other.yml@refs/heads/main',
      'gitlab.com/tarlane/registry//.gitlab-ci.yml#other.yml#refs/heads/main',
      'gitlab.com/tarlane/registry//.gitlab-ci.yml@refs/heads/evil.yml@refs/heads/main',
      'gitlab.com/tarlane/registry//.gitlab-ci.yml#refs/heads/evil.yml#refs/heads/main',
      'gitlab.com/tarlane/registry//.gitlab-ci.yml@refs/heads/evil.yml@0123456789abcdef0123456789abcdef01234567',
      'gitlab.com/tarlane/registry//.gitlab-ci.yml@refs/',
    ]) {
      expect(
        gitlabProvider.matches(
          config,
          gitlabToken({
            project_path: 'tarlane/registry',
            ci_config_ref_uri: ciConfigRefUri,
          }),
        ),
      ).toBe(false);
    }
  });

  it('rejects delimiters inside configured GitLab CI config file selectors', () => {
    for (const file of ['ci/publish@next.yml', 'ci/publish#next.yml']) {
      expect(
        gitlabProvider.matches(
          {
            ...normalizedGitLabConfig({ project_path: 'tarlane/registry' }),
            claims: { project_path: 'tarlane/registry', ci_config_ref_uri: { file } },
          },
          gitlabToken({
            project_path: 'tarlane/registry',
            ci_config_ref_uri: `https://gitlab.com/tarlane/registry//${file}@refs/heads/main`,
          }),
        ),
      ).toBe(false);
    }
  });

  it('matches exact GitLab CI config references when configured as strings', () => {
    const ciConfigRefUri = 'https://gitlab.com/tarlane/registry//ci/publish.yml@refs/heads/main';
    const config = normalizedGitLabConfig({
      project_path: 'tarlane/registry',
      ci_config_ref_uri: ciConfigRefUri,
    });
    expect(
      gitlabProvider.matches(
        config,
        gitlabToken({
          project_path: 'tarlane/registry',
          ci_config_ref_uri: ciConfigRefUri,
        }),
      ),
    ).toBe(true);
    expect(
      gitlabProvider.matches(
        config,
        gitlabToken({
          project_path: 'tarlane/registry',
          ci_config_ref_uri: 'https://gitlab.com/tarlane/registry//ci/other.yml@refs/heads/main',
        }),
      ),
    ).toBe(false);
  });

  it('fails closed when required GitLab match claims differ', () => {
    const config = normalizedGitLabConfig({
      project_path: 'tarlane/registry',
      ci_config_ref_uri: { file: '.gitlab-ci.yml' },
      environment: 'release',
    });
    expect(
      gitlabProvider.matches(
        config,
        gitlabToken(
          {
            project_path: 'tarlane/registry',
            ci_config_ref_uri:
              'https://gitlab.com/tarlane/registry//.gitlab-ci.yml@refs/heads/main',
            environment: 'release',
          },
          { issuer: 'https://gitlab.example.test' },
        ),
      ),
    ).toBe(false);
    expect(
      gitlabProvider.matches(
        config,
        gitlabToken({
          project_path: 'tarlane/other',
          ci_config_ref_uri: 'https://gitlab.com/tarlane/registry//.gitlab-ci.yml@refs/heads/main',
          environment: 'release',
        }),
      ),
    ).toBe(false);
    expect(
      gitlabProvider.matches(
        config,
        gitlabToken({
          project_path: 'tarlane/registry',
          ci_config_ref_uri: 'https://gitlab.com/tarlane/registry//ci/publish.yml@refs/heads/main',
          environment: 'release',
        }),
      ),
    ).toBe(false);
    expect(
      gitlabProvider.matches(
        config,
        gitlabToken({
          project_path: 'tarlane/registry',
          ci_config_ref_uri: 'https://gitlab.com/tarlane/registry//.gitlab-ci.yml@refs/heads/main',
        }),
      ),
    ).toBe(false);
  });

  it('does not match GitLab file selectors against the project path or malformed URIs', () => {
    const config = normalizedGitLabConfig({
      project_path: 'tarlane/registry',
      ci_config_ref_uri: { file: '.gitlab-ci.yml' },
    });
    expect(
      gitlabProvider.matches(
        config,
        gitlabToken({
          project_path: 'tarlane/registry',
          ci_config_ref_uri: 'https://gitlab.com/tarlane/registry/.gitlab-ci.yml@refs/heads/main',
        }),
      ),
    ).toBe(false);
    expect(
      gitlabProvider.matches(
        config,
        gitlabToken({
          project_path: 'tarlane/registry',
          ci_config_ref_uri: 'https://gitlab.com/tarlane/registry//@refs/heads/main',
        }),
      ),
    ).toBe(false);
    expect(
      gitlabProvider.matches(
        {
          ...config,
          claims: { project_path: 'tarlane/registry', ci_config_ref_uri: { file: '' } },
        },
        gitlabToken({
          project_path: 'tarlane/registry',
          ci_config_ref_uri: 'https://gitlab.com/tarlane/registry//.gitlab-ci.yml@refs/heads/main',
        }),
      ),
    ).toBe(false);
    expect(
      gitlabProvider.matches(
        config,
        gitlabToken({
          project_path: 'tarlane/registry',
          ci_config_ref_uri: 42,
        }),
      ),
    ).toBe(false);
  });

  it('does not normalize unsafe path separators before matching GitLab CI config files', () => {
    expect(
      gitlabProvider.matches(
        normalizedGitLabConfig({
          project_path: 'tarlane/registry',
          ci_config_ref_uri: { file: String.raw`ci\publish.yml` },
        }),
        gitlabToken({
          project_path: 'tarlane/registry',
          ci_config_ref_uri: 'https://gitlab.com/tarlane/registry//ci/publish.yml#refs/heads/main',
        }),
      ),
    ).toBe(false);
  });

  it('matches file selectors against the scheme-less claim GitLab documents', () => {
    const config = normalizedGitLabConfig({
      project_path: 'tarlane/platform/registry',
      ci_config_ref_uri: { file: 'ci/publish.yml' },
    });
    expect(
      gitlabProvider.matches(
        config,
        platformConfigRefToken(
          'gitlab.com/tarlane/platform/registry//ci/publish.yml@refs/heads/main',
        ),
      ),
    ).toBe(true);
    expect(
      gitlabProvider.matches(
        config,
        platformConfigRefToken('gitlab.com/tarlane/platform/registry//ci/publish.yml@refs/tags/v1'),
      ),
    ).toBe(true);
    expect(
      gitlabProvider.matches(
        config,
        platformConfigRefToken(
          'gitlab.com/tarlane/platform/registry//ci/other.yml@refs/heads/main',
        ),
      ),
    ).toBe(false);
    expect(
      gitlabProvider.matches(
        config,
        platformConfigRefToken(
          'gitlab.example.com/tarlane/platform/registry//ci/publish.yml@refs/heads/main',
        ),
      ),
    ).toBe(false);
  });

  it('treats omitted CI config and environment selectors as wildcards', () => {
    expect(
      gitlabProvider.matches(
        normalizedGitLabConfig({ project_path: 'tarlane/registry' }),
        gitlabToken({
          project_path: 'tarlane/registry',
          ci_config_ref_uri: 'https://gitlab.com/tarlane/registry//ci/anything.yml@refs/heads/main',
        }),
      ),
    ).toBe(true);
  });

  it('extracts safe session and audit metadata', () => {
    const token = gitlabToken({
      project_path: 'tarlane/registry',
      ref: 'refs/heads/main',
      sha: 'abc123',
      pipeline_id: '1001',
      job_id: '2002',
      ci_config_ref_uri: 'https://gitlab.com/tarlane/registry//.gitlab-ci.yml@refs/heads/main',
      environment: 'release',
    });
    expect(gitlabProvider.sessionMetadata(token)).toEqual({
      repository: 'tarlane/registry',
      ref: 'refs/heads/main',
      sha: 'abc123',
      runId: '1001',
      runAttempt: null,
      workflowRef: 'https://gitlab.com/tarlane/registry//.gitlab-ci.yml@refs/heads/main',
      environment: 'release',
    });
    expect(gitlabProvider.auditMetadata(token)).toEqual({
      provider: 'gitlab',
      issuer: gitlabIssuer,
      hasJti: true,
    });
    expect(gitlabProvider.auditMetadata(gitlabToken({}, { jwtId: null }))).toEqual({
      provider: 'gitlab',
      issuer: gitlabIssuer,
      hasJti: false,
    });
  });

  it('falls back to job id and coerces missing GitLab session metadata to empty values', () => {
    expect(
      gitlabProvider.sessionMetadata(gitlabToken({ project_path: 42, job_id: '2002', ref: 42 })),
    ).toEqual({
      repository: '',
      ref: null,
      sha: null,
      runId: '2002',
      runAttempt: null,
      workflowRef: null,
      environment: null,
    });
  });
});

function platformConfigRefToken(uri: string): VerifiedProviderClaims {
  return gitlabToken({ project_path: 'tarlane/platform/registry', ci_config_ref_uri: uri });
}

function normalizedGitLabConfig(claims: OidcClaims): NormalizedTrustedPublisherConfig {
  const config = gitlabProvider.normalizeConfig({ type: 'gitlab', claims });
  expect(config).not.toBeNull();

  return Object.assign(config!, { repositoryId: '123', repositoryOwnerId: '456' });
}

function gitlabToken(
  claims: OidcClaims,
  overrides: Partial<VerifiedProviderClaims> = {},
): VerifiedProviderClaims {
  return {
    issuer: gitlabIssuer,
    subject: 'project_path:tarlane/registry:ref_type:branch:ref:main',
    audience: 'npm:registry.npmjs.org',
    expiresAt: 1_900_000_300,
    issuedAt: null,
    notBefore: null,
    jwtId: 'jwt-id',
    claims: { project_id: '123', namespace_id: '456', ...claims },
    ...overrides,
  };
}
