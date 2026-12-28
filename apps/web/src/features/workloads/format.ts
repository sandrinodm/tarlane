import type { WorkloadProvider } from '@tarlane/db';

import type { WorkloadClaims } from './model.ts';

/**
 * Dashboard metadata for one workload provider.
 */
export type WorkloadProviderOption = {
  /**
   * Stored provider id.
   */
  value: WorkloadProvider;

  /**
   * Human-readable provider name.
   */
  label: string;

  /**
   * One-line description shown above the provider form.
   */
  description: string;

  /**
   * Whether workloads of this provider can receive publish access (Vercel is read-only in v1).
   */
  supportsPublish: boolean;
};

/**
 * Providers a workload can use, in the order shown on the creation page.
 */
export const workloadProviderOptions: ReadonlyArray<WorkloadProviderOption> = [
  {
    value: 'vercel',
    label: 'Vercel',
    description: 'Builds and deployments on Vercel. Read access only.',

    supportsPublish: false,
  },
  {
    value: 'github',
    label: 'GitHub Actions',
    description: 'Workflows in a GitHub.com repository.',

    supportsPublish: true,
  },
  {
    value: 'gitlab',
    label: 'GitLab CI/CD',
    description: 'Pipelines in a GitLab.com project.',

    supportsPublish: true,
  },
  {
    value: 'circleci',
    label: 'CircleCI',
    description: 'Pipelines in a CircleCI project.',

    supportsPublish: true,
  },
];

/**
 * Display metadata for a provider id, allowing a fallback when an unrecognized provider is shown.
 */
export type WorkloadProviderDisplay = Omit<WorkloadProviderOption, 'value'> & {
  /**
   * Stored provider id.
   */
  value: string;
};

/**
 * Returns the dashboard metadata for a provider, with a generic fallback.
 */
export function providerOption(provider: string): WorkloadProviderDisplay {
  return (
    workloadProviderOptions.find((option) => option.value === provider) ?? {
      value: provider,
      label: provider,
      description: '',

      supportsPublish: false,
    }
  );
}

/**
 * Human-readable provider name, such as "GitHub Actions".
 */
export function providerLabel(provider: string): string {
  return providerOption(provider).label;
}

/**
 * Reads a string claim, or null.
 */
export function claimString(claims: WorkloadClaims, key: string): string | null {
  const value = claims[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Reads a string-array claim, or an empty list.
 */
export function claimStrings(claims: WorkloadClaims, key: string): Array<string> {
  const value = claims[key];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

/**
 * Reads a `{ file }` selector or an exact reference string, or null.
 */
export function claimFileSelector(claims: WorkloadClaims, key: string): string | null {
  const value = claims[key];
  if (typeof value === 'string') {
    return value.length > 0 ? value : null;
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const file = value.file;
    return typeof file === 'string' && file.length > 0 ? file : null;
  }

  return null;
}

/**
 * CircleCI claim names.
 */
export const circleClaims = {
  /**
   * Organization id claim.
   */
  organizationId: 'oidc.circleci.com/org-id',

  /**
   * Project id claim.
   */
  projectId: 'oidc.circleci.com/project-id',

  /**
   * Pipeline definition id claim.
   */
  pipelineDefinitionId: 'oidc.circleci.com/pipeline-definition-id',

  /**
   * Context ids claim.
   */
  contextIds: 'oidc.circleci.com/context-ids',

  /**
   * Repository origin claim.
   */
  vcsOrigin: 'oidc.circleci.com/vcs-origin',
} as const;
