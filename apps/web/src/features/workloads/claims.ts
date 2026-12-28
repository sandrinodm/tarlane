import type { WorkloadProvider } from '@tarlane/db';

import { DEFAULT_READ_TOKEN_TTL_SECONDS } from '@/server/workloads.shared.ts';
import { splitList } from '@/shared/form-schemas.ts';

import type { WorkloadSummary } from './model.ts';

import { circleClaims, claimFileSelector, claimString, claimStrings } from './format.ts';

/**
 * Seconds in one minute, used to convert the read token lifetime the form shows in minutes.
 */
const SECONDS_PER_MINUTE = 60;

/**
 * Vercel environments a workload can allow.
 */
export const vercelEnvironmentOptions = [
  {
    value: 'production',
    label: 'Production',
    description: 'Production deployments.',
  },
  {
    value: 'preview',
    label: 'Preview',
    description: 'Every preview deployment: all branches and approved fork pull requests.',
  },
  {
    value: 'development',
    label: 'Development',
    description: 'Tokens pulled to laptops with vercel env pull.',
  },
] as const;

/**
 * One Vercel environment name.
 */
type VercelEnvironment = (typeof vercelEnvironmentOptions)[number]['value'];

/**
 * Values collected by the workload create and edit forms. Provider-specific fields stay in the form
 * when another provider is selected but are ignored.
 */
export type WorkloadFormValues = {
  /**
   * OIDC provider of the workload.
   */
  provider: WorkloadProvider;

  /**
   * Display name, prefilled from the identity until edited.
   */
  name: string;

  /**
   * Optional description.
   */
  description: string;

  /**
   * Read token lifetime in minutes (5–60).
   */
  readTokenTtlMinutes: number;

  /**
   * Vercel Team ID (`team_…`).
   */
  vercelTeamId: string;

  /**
   * Vercel Project ID (`prj_…`).
   */
  vercelProjectId: string;

  /**
   * Optional Vercel team slug, display only.
   */
  vercelTeamSlug: string;

  /**
   * Optional Vercel project name, display only.
   */
  vercelProjectName: string;

  /**
   * Vercel environments whose deployments match.
   */
  vercelEnvironments: Array<VercelEnvironment>;

  /**
   * Comma-separated Vercel custom environment ids (`env_…`); optional.
   */
  vercelCustomEnvironmentIds: string;

  /**
   * GitHub organization or user.
   */
  organization: string;

  /**
   * GitHub repository name.
   */
  repositoryName: string;

  /**
   * GitHub workflow filename, or an exact workflow reference kept from `npm trust`; optional.
   */
  workflowFilename: string;

  /**
   * GitHub or GitLab environment name; optional.
   */
  environment: string;

  /**
   * GitLab namespace (group and subgroups).
   */
  namespace: string;

  /**
   * GitLab project name.
   */
  projectName: string;

  /**
   * GitLab top-level CI config file, or an exact config reference kept from `npm trust`; optional.
   */
  ciFilePath: string;

  /**
   * CircleCI organization id.
   */
  circleOrganizationId: string;

  /**
   * CircleCI project id.
   */
  circleProjectId: string;

  /**
   * CircleCI pipeline definition id.
   */
  circlePipelineDefinitionId: string;

  /**
   * CircleCI repository origin, `<vcs host>/<org>/<repo>`.
   */
  circleVcsOrigin: string;

  /**
   * Comma-separated CircleCI context ids; optional.
   */
  circleContextIds: string;
};

/**
 * Empty form values for a provider, with the default environments and lifetime.
 */
export function emptyWorkloadFormValues(provider: WorkloadProvider): WorkloadFormValues {
  return {
    provider,
    name: '',
    description: '',
    readTokenTtlMinutes: DEFAULT_READ_TOKEN_TTL_SECONDS / SECONDS_PER_MINUTE,
    vercelTeamId: '',
    vercelProjectId: '',
    vercelTeamSlug: '',
    vercelProjectName: '',
    vercelEnvironments: ['production', 'preview'],
    vercelCustomEnvironmentIds: '',
    organization: '',
    repositoryName: '',
    workflowFilename: '',
    environment: '',
    namespace: '',
    projectName: '',
    ciFilePath: '',
    circleOrganizationId: '',
    circleProjectId: '',
    circlePipelineDefinitionId: '',
    circleVcsOrigin: '',
    circleContextIds: '',
  };
}

/**
 * Workflow or CI config file selector stored in claims.
 */
type FileSelectorClaim = { file: string } | string;

/**
 * Claims payload for a Vercel workload.
 */
type VercelWorkloadClaims = {
  /**
   * Vercel team or owner id.
   */
  owner_id: string;

  /**
   * Vercel project id.
   */
  project_id: string;

  /**
   * Matching standard Vercel deployment environments.
   */
  environments: Array<VercelEnvironment>;

  /**
   * Optional custom Vercel environment ids.
   */
  custom_environment_ids?: Array<string>;
};

/**
 * Claims payload for a CircleCI workload.
 */
type CircleCIWorkloadClaims = {
  /**
   * CircleCI organization id.
   */
  'oidc.circleci.com/org-id': string;

  /**
   * CircleCI project id.
   */
  'oidc.circleci.com/project-id': string;

  /**
   * CircleCI pipeline definition id.
   */
  'oidc.circleci.com/pipeline-definition-id': string;

  /**
   * Optional CircleCI context ids.
   */
  'oidc.circleci.com/context-ids'?: Array<string>;

  /**
   * CircleCI repository origin.
   */
  'oidc.circleci.com/vcs-origin': string;
};

/**
 * Claims payload for a GitHub Actions workload.
 */
type GitHubWorkloadClaims = {
  /**
   * GitHub `owner/repository` path.
   */
  repository: string;

  /**
   * Optional workflow file selector or exact workflow reference.
   */
  workflow_ref?: FileSelectorClaim;

  /**
   * Optional GitHub deployment environment name.
   */
  environment?: string;
};

/**
 * Claims payload for a GitLab CI/CD workload.
 */
type GitLabWorkloadClaims = {
  /**
   * GitLab `namespace/project` path.
   */
  project_path: string;

  /**
   * Optional CI config file selector or exact config reference.
   */
  ci_config_ref_uri?: FileSelectorClaim;

  /**
   * Optional GitLab deployment environment name.
   */
  environment?: string;
};

/**
 * Union of canonical provider claims built by the workload form.
 */
export type BuiltWorkloadClaims =
  | VercelWorkloadClaims
  | CircleCIWorkloadClaims
  | GitHubWorkloadClaims
  | GitLabWorkloadClaims;

/**
 * Display-only labels submitted for a workload.
 */
export type WorkloadLabels = {
  /**
   * Optional display-only owner label.
   */
  subjectOwnerLabel: string | null;

  /**
   * Optional display-only subject label.
   */
  subjectLabel: string | null;
};

/**
 * Populates Vercel-specific form fields from a workload summary.
 */
function applyVercelFormValues(values: WorkloadFormValues, workload: WorkloadSummary): void {
  const claims = workload.claims;
  values.vercelTeamId = claimString(claims, 'owner_id') ?? '';
  values.vercelProjectId = claimString(claims, 'project_id') ?? '';
  values.vercelTeamSlug = workload.subjectOwnerLabel ?? '';
  values.vercelProjectName = workload.subjectLabel ?? '';
  values.vercelEnvironments = claimStrings(claims, 'environments').filter(isVercelEnvironment);
  values.vercelCustomEnvironmentIds = claimStrings(claims, 'custom_environment_ids').join(', ');
}

/**
 * Populates GitHub-specific form fields from a workload summary.
 */
function applyGitHubFormValues(values: WorkloadFormValues, workload: WorkloadSummary): void {
  const claims = workload.claims;
  const [owner = '', ...rest] = (claimString(claims, 'repository') ?? '').split('/');
  values.organization = owner;
  values.repositoryName = rest.join('/');
  values.workflowFilename = claimFileSelector(claims, 'workflow_ref') ?? '';
  values.environment = claimString(claims, 'environment') ?? '';
}

/**
 * Populates GitLab-specific form fields from a workload summary.
 */
function applyGitLabFormValues(values: WorkloadFormValues, workload: WorkloadSummary): void {
  const claims = workload.claims;
  const path = claimString(claims, 'project_path') ?? '';
  const separator = path.lastIndexOf('/');
  values.namespace = separator === -1 ? '' : path.slice(0, separator);
  values.projectName = separator === -1 ? path : path.slice(separator + 1);
  values.ciFilePath = claimFileSelector(claims, 'ci_config_ref_uri') ?? '';
  values.environment = claimString(claims, 'environment') ?? '';
}

/**
 * Populates CircleCI-specific form fields from a workload summary.
 */
function applyCircleCIFormValues(values: WorkloadFormValues, workload: WorkloadSummary): void {
  const claims = workload.claims;
  values.circleOrganizationId = claimString(claims, circleClaims.organizationId) ?? '';
  values.circleProjectId = claimString(claims, circleClaims.projectId) ?? '';
  values.circlePipelineDefinitionId = claimString(claims, circleClaims.pipelineDefinitionId) ?? '';
  values.circleVcsOrigin = claimString(claims, circleClaims.vcsOrigin) ?? '';
  values.circleContextIds = claimStrings(claims, circleClaims.contextIds).join(', ');
}

/**
 * Form values for editing an existing workload, read back from its stored claims.
 */
export function workloadFormValues(workload: WorkloadSummary): WorkloadFormValues {
  const values = emptyWorkloadFormValues(workload.provider);
  values.name = workload.name;
  values.description = workload.description ?? '';
  values.readTokenTtlMinutes = Math.round(workload.readTokenTtlSeconds / SECONDS_PER_MINUTE);

  if (workload.provider === 'vercel') {
    applyVercelFormValues(values, workload);
  } else if (workload.provider === 'github') {
    applyGitHubFormValues(values, workload);
  } else if (workload.provider === 'gitlab') {
    applyGitLabFormValues(values, workload);
  } else {
    applyCircleCIFormValues(values, workload);
  }

  return values;
}

/**
 * Builds the provider claims submitted to the server, in the npm `OidcConfigs` claim shape for
 * GitHub, GitLab, and CircleCI, so the dashboard and `npm trust` store identical claims.
 */
export function buildWorkloadClaims(value: WorkloadFormValues): BuiltWorkloadClaims {
  if (value.provider === 'vercel') {
    return vercelWorkloadClaims(value);
  }

  if (value.provider === 'circleci') {
    return circleWorkloadClaims(value);
  }

  if (value.provider === 'github') {
    return githubWorkloadClaims(value);
  }

  return gitlabWorkloadClaims(value);
}

/**
 * Display-only labels submitted with Vercel workloads; other providers derive them from claims.
 */
export function workloadLabels(value: WorkloadFormValues): WorkloadLabels {
  if (value.provider !== 'vercel') {
    return { subjectOwnerLabel: null, subjectLabel: null };
  }

  return {
    subjectOwnerLabel: emptyToNull(value.vercelTeamSlug),
    subjectLabel: emptyToNull(value.vercelProjectName),
  };
}

/**
 * Claims for a Vercel workload: the team and project ids, the matching environments, and the custom
 * environment ids when there are any.
 */
function vercelWorkloadClaims(value: WorkloadFormValues): VercelWorkloadClaims {
  const customEnvironmentIds = splitList(value.vercelCustomEnvironmentIds);
  const claims: VercelWorkloadClaims = {
    owner_id: value.vercelTeamId.trim(),
    project_id: value.vercelProjectId.trim(),
    environments: vercelEnvironmentOptions.flatMap((option) =>
      value.vercelEnvironments.includes(option.value) ? [option.value] : [],
    ),
  };
  if (customEnvironmentIds.length > 0) {
    claims.custom_environment_ids = customEnvironmentIds;
  }

  return claims;
}

/**
 * Claims for a CircleCI workload: the organization, project and pipeline definition ids, the VCS
 * origin, and the context ids when there are any.
 */
function circleWorkloadClaims(value: WorkloadFormValues): CircleCIWorkloadClaims {
  const contexts = splitList(value.circleContextIds);
  const claims: CircleCIWorkloadClaims = {
    [circleClaims.organizationId]: value.circleOrganizationId.trim(),
    [circleClaims.projectId]: value.circleProjectId.trim(),
    [circleClaims.pipelineDefinitionId]: value.circlePipelineDefinitionId.trim(),
    [circleClaims.vcsOrigin]: value.circleVcsOrigin.trim(),
  };
  if (contexts.length > 0) {
    claims[circleClaims.contextIds] = contexts;
  }

  return claims;
}

/**
 * Claims for a GitHub workload: the repository, then the workflow and environment when set.
 */
function githubWorkloadClaims(value: WorkloadFormValues): GitHubWorkloadClaims {
  const claims: GitHubWorkloadClaims = {
    repository: `${value.organization.trim()}/${value.repositoryName.trim()}`,
  };
  const workflow = fileSelector(value.workflowFilename);
  if (workflow !== null) {
    claims.workflow_ref = workflow;
  }

  addEnvironmentClaim(claims, value.environment);
  return claims;
}

/**
 * Claims for a GitLab workload: the project path, then the CI config and environment when set.
 */
function gitlabWorkloadClaims(value: WorkloadFormValues): GitLabWorkloadClaims {
  const claims: GitLabWorkloadClaims = {
    project_path: `${value.namespace.trim()}/${value.projectName.trim()}`,
  };
  const ciConfig = fileSelector(value.ciFilePath);
  if (ciConfig !== null) {
    claims.ci_config_ref_uri = ciConfig;
  }

  addEnvironmentClaim(claims, value.environment);
  return claims;
}

/**
 * Adds the trimmed environment claim when the form names one. GitHub and GitLab both use it.
 */
function addEnvironmentClaim(claims: { environment?: string }, environment: string): void {
  const trimmed = environment.trim();
  if (trimmed.length > 0) {
    claims.environment = trimmed;
  }
}

/**
 * Builds a `{ file }` selector from a filename, keeps exact references as strings, or returns null.
 */
function fileSelector(value: string): FileSelectorClaim | null {
  const text = value.trim();
  if (text.length === 0) {
    return null;
  }

  return text.includes('@') && text.includes('/') ? text : { file: text };
}

/**
 * Whether a stored environment name is one the form knows.
 */
function isVercelEnvironment(value: string): value is VercelEnvironment {
  return vercelEnvironmentOptions.some((option) => option.value === value);
}

/**
 * Trims text and turns empty strings into null.
 */
function emptyToNull(value: string): string | null {
  const text = value.trim();
  return text.length === 0 ? null : text;
}
