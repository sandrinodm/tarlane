import { canonicalizeWorkloadClaims } from '@tarlane/trusted-publishing';
import { describe, expect, it } from 'vite-plus/test';

import type { WorkloadFormValues } from './claims.ts';
import type { WorkloadSummary } from './model.ts';

import {
  buildWorkloadClaims,
  emptyWorkloadFormValues,
  workloadFormValues,
  workloadLabels,
} from './claims.ts';

const values = (overrides: Partial<WorkloadFormValues>): WorkloadFormValues => ({
  ...emptyWorkloadFormValues(overrides.provider ?? 'github'),
  ...overrides,
});

const summary = (overrides: Partial<WorkloadSummary>): WorkloadSummary => ({
  id: 'wl_1',
  name: 'Workload',
  description: null,
  provider: 'github',
  subjectOwnerLabel: null,
  subjectLabel: null,
  subjectOwnerId: '1',
  subjectId: '2',
  claims: {},
  enabled: true,
  origin: 'dashboard',
  readTokenTtlSeconds: 1800,
  audience: 'npm:registry.example.com',
  audienceIsCurrent: true,
  packageGrantCount: 0,
  organizationGrantCount: 0,
  publishGrantCount: 0,
  lastExchangedAt: null,
  createdAt: 1_714_000_000,
  updatedAt: 1_714_000_000,
  createdByEmail: null,
  createdByTokenName: null,
  ...overrides,
});

describe('buildWorkloadClaims', () => {
  it('builds GitHub and GitLab claims in the npm trust format', () => {
    expect(
      JSON.stringify(
        buildWorkloadClaims(
          values({
            provider: 'github',
            organization: 'tarlane',
            repositoryName: 'dashboard',
            workflowFilename: 'release.yml',
            environment: 'production',
          }),
        ),
      ),
    ).toBe(
      '{"repository":"tarlane/dashboard","workflow_ref":{"file":"release.yml"},"environment":"production"}',
    );

    expect(
      JSON.stringify(
        buildWorkloadClaims(
          values({
            provider: 'gitlab',
            environment: 'production',
            namespace: 'tarlane/platform',
            projectName: 'dashboard',
            ciFilePath: '.gitlab-ci.yml',
          }),
        ),
      ),
    ).toBe(
      '{"project_path":"tarlane/platform/dashboard","ci_config_ref_uri":{"file":".gitlab-ci.yml"},"environment":"production"}',
    );
  });

  it('builds CircleCI claims with optional contexts', () => {
    expect(
      buildWorkloadClaims(
        values({
          provider: 'circleci',
          circleOrganizationId: '94b40e60-cfd5-486f-a04b-507abf27a83d',
          circleProjectId: 'ff4d0d0d-5033-48c5-81e6-7c14a4715837',
          circlePipelineDefinitionId: 'c959a6e7-5b83-4bc1-b46f-37bf13513490',
          circleVcsOrigin: 'github.com/tarlane/dashboard',
          circleContextIds: ' a1b2c3d4-e5f6-7890-abcd-ef1234567890 , ',
        }),
      ),
    ).toEqual({
      'oidc.circleci.com/org-id': '94b40e60-cfd5-486f-a04b-507abf27a83d',
      'oidc.circleci.com/project-id': 'ff4d0d0d-5033-48c5-81e6-7c14a4715837',
      'oidc.circleci.com/pipeline-definition-id': 'c959a6e7-5b83-4bc1-b46f-37bf13513490',
      'oidc.circleci.com/context-ids': ['a1b2c3d4-e5f6-7890-abcd-ef1234567890'],
      'oidc.circleci.com/vcs-origin': 'github.com/tarlane/dashboard',
    });
  });

  it('omits empty GitHub and GitLab selectors so repository-wide workloads are possible', () => {
    expect(
      buildWorkloadClaims(
        values({ provider: 'github', organization: 'acme', repositoryName: 'widget' }),
      ),
    ).toEqual({
      repository: 'acme/widget',
    });
    expect(
      buildWorkloadClaims(values({ provider: 'gitlab', namespace: 'acme', projectName: 'widget' })),
    ).toEqual({
      project_path: 'acme/widget',
    });
  });

  it('keeps exact workflow references from npm trust as strings', () => {
    expect(
      buildWorkloadClaims(
        values({
          provider: 'github',
          organization: 'acme',
          repositoryName: 'widget',
          workflowFilename: 'acme/widget/.github/workflows/release.yml@refs/heads/main',
        }),
      ),
    ).toEqual({
      repository: 'acme/widget',
      workflow_ref: 'acme/widget/.github/workflows/release.yml@refs/heads/main',
    });
  });

  it('produces claims the canonical workload adapter accepts unchanged', () => {
    const claims = buildWorkloadClaims(
      values({
        provider: 'github',
        organization: 'tarlane',
        repositoryName: 'dashboard',
        workflowFilename: 'release.yml',
        environment: 'production',
      }),
    );
    expect(canonicalizeWorkloadClaims('github', claims)?.claimsJson).toBe(JSON.stringify(claims));
  });
});

describe('Vercel claims', () => {
  it('defaults to production and preview, with environments in display order', () => {
    const form = emptyWorkloadFormValues('vercel');
    expect(form.vercelEnvironments).toEqual(['production', 'preview']);
    expect(form.readTokenTtlMinutes).toBe(30);

    expect(
      buildWorkloadClaims({
        ...form,
        vercelTeamId: ' team_abc123 ',
        vercelProjectId: 'prj_xyz789',
        vercelEnvironments: ['preview', 'production', 'development'],
        vercelCustomEnvironmentIds: 'env_b, env_a',
      }),
    ).toEqual({
      owner_id: 'team_abc123',
      project_id: 'prj_xyz789',
      environments: ['production', 'preview', 'development'],
      custom_environment_ids: ['env_b', 'env_a'],
    });
  });

  it('submits team slug and project name as display labels for Vercel only', () => {
    expect(
      workloadLabels({
        ...emptyWorkloadFormValues('vercel'),
        vercelTeamSlug: 'acme',
        vercelProjectName: ' ',
      }),
    ).toEqual({ subjectOwnerLabel: 'acme', subjectLabel: null });
    expect(workloadLabels(values({ provider: 'github', vercelTeamSlug: 'ignored' }))).toEqual({
      subjectOwnerLabel: null,
      subjectLabel: null,
    });
  });
});

describe('workloadFormValues', () => {
  it('reads GitHub, GitLab, CircleCI, and Vercel claims back into the edit form', () => {
    expect(
      workloadFormValues(
        summary({
          provider: 'github',
          claims: {
            repository: 'acme/widget',
            workflow_ref: { file: 'release.yml' },
            environment: 'prod',
          },
          readTokenTtlSeconds: 900,
        }),
      ),
    ).toMatchObject({
      organization: 'acme',
      repositoryName: 'widget',
      workflowFilename: 'release.yml',
      environment: 'prod',
      readTokenTtlMinutes: 15,
    });

    expect(
      workloadFormValues(
        summary({ provider: 'gitlab', claims: { project_path: 'group/sub/widget' } }),
      ),
    ).toMatchObject({ namespace: 'group/sub', projectName: 'widget', ciFilePath: '' });

    expect(
      workloadFormValues(
        summary({
          provider: 'circleci',
          claims: {
            'oidc.circleci.com/org-id': 'org',
            'oidc.circleci.com/project-id': 'project',
            'oidc.circleci.com/pipeline-definition-id': 'pipeline',
            'oidc.circleci.com/context-ids': ['a', 'b'],
            'oidc.circleci.com/vcs-origin': 'github.com/acme/widget',
          },
        }),
      ),
    ).toMatchObject({
      circleOrganizationId: 'org',
      circleContextIds: 'a, b',
      circleVcsOrigin: 'github.com/acme/widget',
    });

    const vercel = workloadFormValues(
      summary({
        provider: 'vercel',
        subjectOwnerLabel: 'acme',
        subjectLabel: null,
        claims: { owner_id: 'team_a', project_id: 'prj_b', environments: ['production'] },
      }),
    );
    expect(vercel).toMatchObject({
      vercelTeamId: 'team_a',
      vercelProjectId: 'prj_b',
      vercelTeamSlug: 'acme',
      vercelProjectName: '',
      vercelEnvironments: ['production'],
    });
    expect(buildWorkloadClaims(vercel)).toEqual({
      owner_id: 'team_a',
      project_id: 'prj_b',
      environments: ['production'],
    });
  });
});
