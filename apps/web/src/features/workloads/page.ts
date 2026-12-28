import type { H } from '@/ui/document.ts';
import type { Context, Load, Screen } from '@/ui/elements.ts';

import { machines, permissions } from '@/features/access/components.ts';
import { getWorkloadGrantTargetsHandler } from '@/features/access/workload/operations.server.ts';
import { NotFound } from '@/server/runtime/errors.server.ts';
import { workloadIdentityLabel } from '@/server/services/workloads.service.ts';
import {
  code,
  date,
  facts,
  field,
  fold,
  form,
  link,
  path,
  pick,
  rows,
  selectedTab,
  state,
  tabs,
} from '@/ui/elements.ts';
import { Effect } from 'effect';

import type { WorkloadDetail } from './model.ts';

import { editor, newWorkload } from './editor.ts';
import { providerLabel, providerOption, workloadProviderOptions } from './format.ts';
import {
  getWorkloadHandler,
  getWorkloadSessionsHandler,
  listWorkloadsHandler,
} from './operations.server.ts';
import { setup, setupIssue } from './setup.ts';

/**
 * Workload directory and per-provider trust editors.
 */
export const workloads = Effect.fn('Dashboard.workloads')(function* (ctx: Context): Load<Screen> {
  const chosen = workloadProviderOptions.find(
    (o) => o.value === ctx.url.searchParams.get('provider'),
  );
  if (chosen && ctx.user.role === 'admin') {
    return newWorkload(chosen.value);
  }

  const list = yield* listWorkloadsHandler();
  return {
    title: 'Workloads',
    draw: (h) =>
      h.div.children(
        h.div
          .class('line', 'work-intro')
          .children(
            h.p.children(
              'Give CI jobs short-lived npm access using their OpenID Connect identity. Match a job, grant package access, then configure the runner.',
            ),
            ctx.user.role === 'admin' &&
              link(h, '/workloads?provider=github', 'New workload', 'primary'),
          ),
        rows(
          h,
          'workloads',
          ['Workload', 'Provider', 'Subject', 'State', 'Grants', 'Last exchange'],
          {
            body: list.map((w) => [
              link(h, path('/workloads', w.id), w.name),
              providerLabel(w.provider),
              workloadIdentityLabel(w),
              state(h, w.enabled ? 'enabled' : 'disabled'),
              String(w.packageGrantCount + w.organizationGrantCount),
              date(h, w.lastExchangedAt),
            ]),
          },
        ),
      ),
  };
});

/**
 * Scope the grant picker to the targets this user manages.
 */
function workloadAccess(
  h: H,
  w: WorkloadDetail,
  {
    search,
    targets,
  }: { search: string; targets: Effect.Success<ReturnType<typeof getWorkloadGrantTargetsHandler>> },
) {
  const data = { workloadId: w.id };
  const existing = new Set(
    w.grants.map((g) =>
      g.packageName ? 'package/' + g.packageName : 'organization/' + g.organizationId,
    ),
  );
  const available = targets.filter((t) => !existing.has(t.kind + '/' + t.value));
  return h.div.children(
    h.div
      .class('line', 'work-intro')
      .children(
        h.p.children(
          'A package grant covers one package. An organization grant covers the whole scope. Include any private dependencies your job installs.',
        ),
        link(h, '?tab=setup', 'Configure CI →'),
      ),
    !w.enabled && h.p.class('notice').children('Enable this workload before adding grants.'),

    h.form
      .class('lookup')
      .children(
        h.input.attrs({ type: 'hidden', name: 'tab', value: 'access' }),
        field(h, 'q', 'Find a grant target', { value: search, type: 'search', required: false }),
        h.button.children('Search'),
      ),
    w.enabled &&
      available.length === 0 &&
      h.small.children('No additional matching targets. Search for a package or scope you manage.'),
    ...(['package', 'organization'] as const).map((kind) => {
      const options = available.filter((t) => t.kind === kind);
      return (
        w.enabled &&
        options.length > 0 &&
        fold(
          h,
          'Grant ' + kind + ' access',
          form(h, 'createWorkloadGrant', 'Add grant', {
            values: data,
            controls: [
              pick(h, kind === 'package' ? 'packageName' : 'organizationId', 'Target', {
                choices: options.map((t) => [t.value, t.label]),
              }),
              ...permissions(h, providerOption(w.provider).supportsPublish),
            ],
          }),
        )
      );
    }),
    machines(h, w.grants, (g) => w.manageableGrantIds.includes(g.id)),
  );
}

/**
 * Always show the trust audience, including any divergence from the registry.
 */
function identitySummary(h: H, w: WorkloadDetail) {
  return h.div.children(
    facts(h, {
      Provider: providerLabel(w.provider),
      Subject: workloadIdentityLabel(w),
      Status: state(h, w.enabled ? 'enabled' : 'disabled'),
      Audience: w.audience,
      'Read lifetime': w.readTokenTtlSeconds / 60 + ' min',
      'Last exchange': date(h, w.lastExchangedAt),
    }),
    !w.audienceIsCurrent &&
      h.p
        .attr('role', 'alert')
        .children('The registry audience has changed. Current audience · ', w.currentAudience),
  );
}

/**
 * Surface the next action alongside the saved selectors and overlapping identities.
 */
function identity(h: H, w: WorkloadDetail) {
  const issue = setupIssue(w);
  return h.div
    .class('identity')
    .children(
      h.div.children(
        h.h2.children('Trust policy'),
        w.description && h.p.children(w.description),
        code(h, JSON.stringify(w.claims, null, 2)),
        fold(
          h,
          'Pinned identifiers',
          facts(h, { 'Owner ID': w.subjectOwnerId, 'Subject ID': w.subjectId }),
        ),
        w.relatedWorkloads.length > 0 &&
          fold(
            h,
            'Related workloads',
            h.p.children(
              'A job matching multiple identities receives their combined read scopes and the shortest read lifetime.',
            ),
            ...w.relatedWorkloads.map((other) => link(h, path('/workloads', other.id), other.name)),
          ),
      ),
      h.aside.children(
        h.h2.children('Connect your job'),
        h.p.children(
          issue ??
            'Use the generated configuration, then run your job and check for a new session.',
        ),
        link(
          h,
          '?tab=access',
          '01   Access · ' +
            String(w.grants.length) +
            (w.grants.length === 1 ? ' grant →' : ' grants →'),
        ),
        link(h, '?tab=setup', '02   Configure ' + providerLabel(w.provider) + ' →'),
        link(h, '?tab=sessions', '03   Verify the exchange →'),
      ),
    );
}

/**
 * Separate request paths for grant candidates and sensitive session details.
 */
export const workload = Effect.fn('Dashboard.workload')(function* (
  { user, url }: Context,
  workloadId: string,
): Load<Screen> {
  const data = { workloadId };
  const w = yield* getWorkloadHandler(data);
  if (!w) {
    return yield* new NotFound();
  }

  const admin = user.role === 'admin';
  const panels = ['identity', 'access', 'setup', 'sessions'];
  const tab = selectedTab(url, panels);
  const sessions = tab === 'sessions' ? yield* getWorkloadSessionsHandler(data) : [];
  const search = url.searchParams.get('q') ?? '';
  const targets = tab === 'access' ? yield* getWorkloadGrantTargetsHandler({ query: search }) : [];
  return {
    title: w.name,
    draw: (h) =>
      h.div.children(
        identitySummary(h, w),
        tabs(h, url, panels),
        tab === 'identity' &&
          h.div.children(
            identity(h, w),
            admin && fold(h, 'Edit identity', editor(h, w.provider, w)),
            admin &&
              fold(
                h,
                'Administration',
                form(
                  h,
                  'setWorkloadEnabled',
                  w.enabled ? 'Disable and revoke sessions' : 'Enable workload',
                  {
                    values: { ...data, enabled: String(!w.enabled) },
                    controls: [],
                    danger: w.enabled,
                  },
                ),
                form(h, 'deleteWorkload', 'Delete workload', {
                  values: data,
                  controls: [],
                  danger: true,
                }),
              ),
          ),
        tab === 'access' && workloadAccess(h, w, { search, targets }),
        tab === 'setup' && setup(h, w),
        tab === 'sessions' && sessionsPanel(h, data, admin, sessions),
      ),
  };
});

/**
 * Any viewer can verify a job. Only administrators can invalidate the workload's sessions.
 */
function sessionsPanel(
  h: H,
  data: { workloadId: string },
  admin: boolean,
  sessions: Effect.Success<ReturnType<typeof getWorkloadSessionsHandler>>,
) {
  return h.div.children(
    h.div
      .class('line', 'work-intro')
      .children(
        h.p.children(
          'Check each exchange against the expected repository, job and lifetime. Inspect a session for its ref, workflow and run ID.',
        ),
        link(h, '?tab=setup', 'Review setup →'),
      ),
    admin &&
      fold(
        h,
        'Revoke sessions',
        h.p.children(
          'This ends active sessions. Disable the workload under Identity to also block future exchanges.',
        ),
        form(h, 'revokeWorkloadSessions', 'Revoke all sessions', {
          values: data,
          controls: [],
          danger: true,
        }),
      ),
    rows(h, 'sessions', ['Token', 'Repository', 'Status', 'Created', 'Expires', 'Context'], {
      empty:
        'No sessions yet. Run the configured job and check the audience, claims and grants if no exchange appears.',
      body: sessions.map((s) => [
        h.div.children(s.tokenName, h.small.children(s.kind)),
        s.repository,
        state(h, s.status),
        date(h, s.createdAt),
        date(h, s.expiresAt),
        fold(
          h,
          'Inspect',
          code(
            h,
            JSON.stringify(
              {
                ref: s.ref,
                sha: s.sha,
                workflow: s.workflowRef,
                run: s.runId,
                attempt: s.runAttempt,
                environment: s.environment,
                metadata: s.clientMetadata,
              },
              null,
              2,
            ),
          ),
        ),
      ]),
    }),
  );
}
