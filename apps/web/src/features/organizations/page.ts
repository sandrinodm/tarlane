import type { Context, Load, Screen } from '@/ui/elements.ts';

import { npmAccess } from '@/features/access/page.ts';
import { code, date, field, fold, form, link, path, rows, state } from '@/ui/elements.ts';
import { Effect } from 'effect';

import {
  getOrganizationDetailHandler,
  getOrganizationManagementHandler,
} from './operations.server.ts';

/**
 * Organization list and creation.
 */
export const organizations = Effect.fn('Dashboard.organizations')(function* (
  ctx: Context,
): Load<Screen> {
  const { organizations: list } = yield* getOrganizationManagementHandler();
  return {
    title: 'Organizations',
    draw: (h) =>
      h.div.children(
        ctx.user.role === 'admin' &&
          fold(
            h,
            'New organization',
            form(h, 'createOrganization', 'Create organization', {
              values: {},
              controls: [
                field(h, 'slug', 'Slug without @'),
                field(h, 'displayName', 'Display name'),
                field(h, 'description', 'Description', {
                  value: '',
                  type: 'text',
                  required: false,
                }),
              ],
            }),
          ),
        rows(h, 'organizations', ['Scope', 'Name', 'Packages', 'State', 'Last publish'], {
          body: list.map((o) => [
            link(h, path('/npm/organizations', o.slug), o.scope),
            o.displayName,
            String(o.packageCount),
            state(h, o.status),
            date(h, o.latestPackageUpdatedAt),
          ]),
        }),
      ),
  };
});

/**
 * Organization inventory, client commands and inherited permission editor.
 */
export const organization = Effect.fn('Dashboard.organization')(function* (
  ctx: Context,
  slug: string,
): Load<Screen> {
  const result = yield* getOrganizationDetailHandler({ slug: slug.replace(/^@/u, '') });
  const { organization: o, packages: list, commands } = result;
  const target = { organizationId: o.id };
  const access = yield* npmAccess(target);
  return {
    title: o.scope,
    draw: (h) =>
      h.div.children(
        h.p.children(o.displayName, ' · ', o.description ?? '', state(h, o.status)),
        fold(
          h,
          'Configure npm',
          code(h, commands.registryConfig),
          code(h, commands.init),
          code(h, commands.publishPublic),
        ),
        rows(h, 'organization packages', ['Package', 'Latest', 'Access', 'Updated'], {
          body: list.map((p) => [
            link(h, path('/npm/packages', p.name), p.name),
            p.latestVersion,
            state(h, p.visibility),
            date(h, p.updatedAt),
          ]),
        }),
        access(h),
        ctx.user.role === 'admin' &&
          fold(
            h,
            'Organization settings',
            form(h, 'updateOrganization', 'Save organization', {
              values: target,
              controls: [
                field(h, 'displayName', 'Display name', { value: o.displayName }),
                field(h, 'description', 'Description', {
                  value: o.description ?? '',
                  type: 'text',
                  required: false,
                }),
              ],
            }),
            o.status === 'archived'
              ? form(h, 'restoreOrganization', 'Restore organization', { values: target })
              : form(h, 'archiveOrganization', 'Archive organization', {
                  values: target,
                  controls: [],
                  danger: true,
                }),
          ),
      ),
  };
});
