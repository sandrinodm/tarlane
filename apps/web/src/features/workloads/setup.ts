import type { H } from '@/ui/document.ts';
import type { Cell } from '@/ui/elements.ts';

import { invalid } from '@/server/runtime/errors.server.ts';
import { code, fold, link } from '@/ui/elements.ts';

import type { WorkloadDetail } from './model.ts';

import { workloadFormValues } from './claims.ts';
import { providerLabel } from './format.ts';
import * as snippets from './snippets.ts';

/**
 * One npm scope can occur on many grants. Generate only literal scope names.
 */
function registryScopes(w: WorkloadDetail) {
  const scopes = new Set<string>();
  for (const grant of w.grants) {
    if (grant.organizationArchived) {
      continue;
    }

    const scope = grant.packageName?.split('/')[0] ?? grant.organizationScope;
    if (scope && /^@[a-z0-9][a-z0-9._-]*$/iu.test(scope)) {
      scopes.add(scope);
    }
  }

  return Array.from(scopes).toSorted();
}

/**
 * Use the granted scopes in the client configuration. Unscoped packages require a default registry
 * or a command-level registry override.
 */
function clients(h: H, w: WorkloadDetail, ctx: snippets.SetupContext) {
  const scopes = registryScopes(w);
  const npm = scopes.map((scope) => scope + ':registry=' + ctx.registryUrl + '/');
  const unscoped = w.grants.some((g) => g.packageName && !g.packageName.startsWith('@'));
  if (unscoped) {
    npm.push('registry=' + ctx.registryUrl + '/');
  }

  return h.div.children(
    h.p.children(
      'Add the registry mapping to the project .npmrc. Keep credentials out of version control.',
    ),
    unscoped &&
      h.p
        .class('notice')
        .children(
          'A default registry routes all unscoped packages here. Check upstream availability before changing it.',
        ),
    npm.length === 0 && h.small.children('Replace @your-org with your package scope.'),
    code(h, npm.join('\n') || snippets.projectNpmrc(ctx)),
    fold(
      h,
      'Yarn Berry · .yarnrc.yml',
      h.p.children('Provide TARLANE_NPM_TOKEN at install time using the helper with --print.'),
      code(h, snippets.yarnrc(ctx, scopes, unscoped)),
    ),
  );
}

/**
 * Exact refs include the repository, path and ref. The job example needs the filename only.
 */
function jobs(w: WorkloadDetail, ctx: snippets.SetupContext) {
  const values = workloadFormValues(w);
  const ref = values.workflowFilename || values.ciFilePath;
  const selectors = {
    configFile: ref.split('@')[0]?.split('/').at(-1) || null,
    environment: values.environment || null,
  };
  switch (w.provider) {
    case 'github':
      return {
        hint: 'Merge this job into the matching workflow under jobs. Keep your trigger and grant id-token: write to this job. Match the filename and environment in Identity.',
        install: snippets.githubInstallWorkflow(ctx, selectors),
        publish: snippets.githubPublishWorkflow(ctx, selectors),
      };
    case 'gitlab':
      return {
        hint: 'Add the job to the matching CI file. The id_tokens entry requests a token for the registry audience.',
        install: snippets.gitlabInstallJob(ctx, selectors),
        publish: snippets.gitlabPublishJob(ctx, selectors),
      };
    case 'circleci':
      return {
        hint: 'Add these steps after checkout and Node setup in the matching CircleCI pipeline. Include any required contexts.',
        install: snippets.circleciInstallSteps(ctx),
        publish: snippets.circleciPublishSteps(ctx),
      };
    case 'vercel':
      return {
        hint: 'Enable OIDC for the project. Set the helper variables for the allowed environments, then choose your install command in the build settings.',
        install: null,
        publish: null,
      };
    default:
      throw invalid('Unknown workload provider.');
  }
}

/**
 * Announce known blockers without claiming that a generated example has been executed.
 */
export function setupIssue(w: WorkloadDetail) {
  if (!w.enabled) {
    return 'This workload is disabled. An administrator can enable it under Identity.';
  }

  if (!w.audienceIsCurrent) {
    return 'The saved audience no longer matches the registry. Create a replacement identity with the current audience before switching jobs.';
  }

  if (!w.grants.some((g) => !g.organizationArchived)) {
    return 'Grant access to a package or active organization before running the install job.';
  }

  return null;
}

/**
 * Numbered anchors provide direct links to each instruction and its matching code.
 */
function step(h: H, title: string, ...parts: Array<Cell>) {
  return h.section
    .class('run-step')
    .attr('id', title.split(' ')[0]?.toLowerCase())
    .children(h.h3.children(title), h.div.children(...parts));
}

/**
 * Render the configuration for the current provider and the operations actually granted.
 */
export function setup(h: H, w: WorkloadDetail) {
  const ctx = snippets.createSetupContext(w.registryUrl, w.currentAudience);
  const example = jobs(w, ctx);
  const issue = setupIssue(w);
  const publish = w.grants.filter(
    (g) => g.permission === 'publish' && g.actions.allowPublish && !g.organizationArchived,
  );
  return h.div
    .class('runbook')
    .children(
      h.div
        .class('line')
        .children(
          h.h2.children(providerLabel(w.provider), ' setup'),
          link(h, '?tab=access', 'Review grants →'),
        ),
      issue && h.p.class('notice').children(issue),
      ctx.isPlaceholder &&
        h.p
          .class('notice')
          .children(
            'Examples use registry.example.com. Set NPM_REGISTRY_PUBLIC_URL to an HTTPS origin without a path, credentials, query or fragment before running them.',
          ),
      step(h, 'Client configuration', clients(h, w, ctx)),
      step(
        h,
        'Authentication helper',
        h.p.children(
          'Save the helper in your repository at ',
          h.code.children(snippets.HELPER_SCRIPT_PATH),
          '. It uses the job identity to write a temporary read token to your npm user configuration.',
        ),
        link(
          h,
          '/workloads/helper/tarlane-npm-auth.mjs',
          'Download tarlane-npm-auth.mjs ↓',
          'primary',
        ),
        h.small.children('CI environment variables'),
        code(h, snippets.helperEnvironment(ctx)),
        fold(h, 'Review the helper script', code(h, snippets.TARLANE_NPM_AUTH_SCRIPT)),
        fold(
          h,
          'Token exchange',
          h.p.children(
            'The response contains a temporary credential. Keep both tokens out of logs.',
          ),
          code(h, snippets.curlExchange(ctx)),
        ),
      ),
      step(
        h,
        'Install packages',
        h.p.children(example.hint),
        example.install
          ? code(h, example.install)
          : h.div.children(
              ...snippets
                .vercelInstallCommands()
                .map((c) => h.div.children(h.small.children(c.client), code(h, c.command))),
            ),
      ),
      !issue &&
        example.publish &&
        publish.length > 0 &&
        step(
          h,
          'Publish packages',
          h.p.children(
            'Use a dedicated release workflow. Publish the first version with a token. For existing packages, npm requests its own publish credential. This identity can publish to ',
            publish.map((g) => g.packageName ?? g.organizationScope).join(', '),
            '.',
          ),
          code(h, example.publish),
        ),
      step(
        h,
        'Verify the exchange',
        h.p.children(
          'Run the job. Inspect the new session and check its source, run ID and expiry. If the exchange succeeds but installation fails, check your registry mapping and dependency grants.',
        ),
        link(h, '?tab=sessions', 'Inspect sessions →'),
      ),
    );
}
