import type { H } from '@/ui/document.ts';
import type { Screen } from '@/ui/elements.ts';
import type { WorkloadProvider } from '@tarlane/db';

import { invalid } from '@/server/runtime/errors.server.ts';
import { field, form, link, toggle } from '@/ui/elements.ts';

import type { WorkloadDetail } from './model.ts';

import { emptyWorkloadFormValues, vercelEnvironmentOptions, workloadFormValues } from './claims.ts';
import { providerOption, workloadProviderOptions } from './format.ts';

/**
 * Provider-specific instructions stay beside the selectors they describe.
 */
const guidance = Object.freeze({
  github:
    'Use the owner and repository on GitHub.com. For a private repository, the dashboard may need TRUSTED_PUBLISHING_GITHUB_TOKEN to resolve its ID.',
  gitlab:
    'Include subgroups in the namespace. For a private GitLab.com project, the dashboard may need TRUSTED_PUBLISHING_GITLAB_TOKEN to resolve its ID.',
  circleci:
    'Use the three UUIDs from the project and pipeline settings. Match the VCS origin exactly, including the host.',
  vercel:
    'Match the team and project by ID. Display labels can change without changing trust. Enable OIDC for the project and choose only the environments that need installs.',
});

/**
 * A separate URL for each provider keeps the form navigable without client state.
 */
export function newWorkload(provider: WorkloadProvider): Screen {
  const option = providerOption(provider);
  return {
    title: 'New workload',
    draw: (h) =>
      h.div.class('work-editor').children(
        h.aside.children(
          h.small.children('01 / Identity provider'),
          h.nav.attr('aria-label', 'Identity provider').children(
            workloadProviderOptions.map((o) =>
              h.a
                .attrs({
                  href: '/workloads?provider=' + o.value,
                  'aria-current': provider === o.value ? 'page' : 'false',
                })
                .children(o.label),
            ),
          ),
          link(h, '/workloads', '← All workloads'),
        ),
        h.div.children(
          h.h2.children(option.label),
          h.p.children(option.description),
          editor(h, provider),
        ),
        h.aside.children(
          h.small.children('Trust settings'),
          h.p.children(guidance[provider]),
          h.h3.children('After creation'),
          h.p.children(
            'Grant access to a package or organization, then copy your generated setup into CI.',
          ),
          h.p.children(
            option.supportsPublish
              ? 'Use separate identities for builds and releases.'
              : 'Vercel deployments can only read packages.',
          ),
        ),
      ),
  };
}

/**
 * Bind only fields used by the selected provider. Existing exact references survive edits.
 */
function selectors(h: H, v: ReturnType<typeof emptyWorkloadFormValues>) {
  /**
   * Empty optional claims place no restriction on the corresponding field.
   */
  const input = (key: keyof typeof v, label: string, placeholder: string, required = true) =>
    field(h, key, label, { value: String(v[key]), placeholder, required });
  switch (v.provider) {
    case 'github':
      return [
        input('organization', 'GitHub owner', 'acme'),
        input('repositoryName', 'Repository', 'widget'),
        input('workflowFilename', 'Workflow filename · optional', 'ci.yml', false),
        input('environment', 'Environment · optional', 'build', false),
        h.small
          .class('wide')
          .children(
            'Use the filename under .github/workflows/. A blank filename allows any workflow in this repository. A blank environment allows any environment.',
          ),
      ];
    case 'gitlab':
      return [
        input('namespace', 'Namespace', 'acme/frontend'),
        input('projectName', 'Project', 'widget'),
        input('ciFilePath', 'CI config filename · optional', '.gitlab-ci.yml', false),
        input('environment', 'Environment · optional', 'build', false),
        h.small
          .class('wide')
          .children(
            'Leaving either selector blank allows any value for that claim within this project.',
          ),
      ];
    case 'circleci':
      return [
        input('circleOrganizationId', 'Organization ID', 'Organization UUID'),
        input('circleProjectId', 'Project ID', 'Project UUID'),
        input('circlePipelineDefinitionId', 'Pipeline definition ID', 'Pipeline definition UUID'),
        input('circleVcsOrigin', 'VCS origin', 'github.com/acme/widget'),
        input('circleContextIds', 'Context IDs · optional', 'Comma-separated UUIDs', false),
      ];
    case 'vercel':
      return [
        input('vercelTeamId', 'Team ID', 'team_…'),
        input('vercelProjectId', 'Project ID', 'prj_…'),
        input('vercelTeamSlug', 'Team slug · optional', 'acme', false),
        input('vercelProjectName', 'Project name · optional', 'widget', false),
        h.fieldset.class('wide', 'environments').children(
          h.legend.children('Allowed environments'),
          vercelEnvironmentOptions.map((o) =>
            h.div.children(
              toggle(h, o.value, o.label, { checked: v.vercelEnvironments.includes(o.value) }),
              h.small.children(o.description),
            ),
          ),
        ),
        input('vercelCustomEnvironmentIds', 'Custom environment IDs · optional', 'env_…', false),
      ];
    default:
      throw invalid('Unknown workload provider.');
  }
}

/**
 * One form serves creation and administrative edits. Changing trust invalidates live sessions.
 */
export function editor(h: H, provider: WorkloadProvider, w?: WorkloadDetail) {
  const v = w ? workloadFormValues(w) : emptyWorkloadFormValues(provider);
  return form(h, w ? 'updateWorkload' : 'createWorkload', w ? 'Save identity' : 'Create workload', {
    values: w ? { workloadId: w.id, revision: w.revision, provider } : { provider },
    controls: [
      h.div.class('work-fields').children(
        field(h, 'name', 'Workload name', { value: v.name, placeholder: 'Widget CI' }),
        field(h, 'readTokenTtlMinutes', 'Read lifetime · minutes', {
          type: 'number',
          value: String(v.readTokenTtlMinutes),
          min: '5',
          max: '60',
          hint: '5–60 minutes',
        }),
        h.div.class('wide').children(
          field(h, 'description', 'Description · optional', {
            value: v.description,
            required: false,
            placeholder: 'What does this job do?',
          }),
        ),
      ),
      h.fieldset
        .class('work-fields')
        .children(h.legend.children('Match these claims'), ...selectors(h, v)),
      w &&
        h.small.children(
          'Changing the selectors or token lifetime revokes active sessions. Running jobs must authenticate again.',
        ),
    ],
  });
}
