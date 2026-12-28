import type { Context, Load, Screen } from '@/ui/elements.ts';

import { getRegistryManagementHandler } from '@/features/registry/operations.server.ts';
import { code, date, field, fold, form, link, path, rows, section, state } from '@/ui/elements.ts';
import { Effect } from 'effect';

/**
 * Failed upload review and bounded maintenance.
 */
export const releases = Effect.fn('Dashboard.releases')(function* (ctx: Context): Load<Screen> {
  const { publishAttempts } = yield* getRegistryManagementHandler('releases');
  return {
    title: 'Releases',
    draw: (h) =>
      h.div.children(
        rows(
          h,
          'publish attempts',
          ['Package', 'Version', 'Status', 'Started', 'Finished', 'Details'],
          {
            body: publishAttempts.map((a) => [
              link(h, path('/npm/packages', a.packageName), a.packageName),
              a.version,
              state(h, a.status),
              date(h, a.startedAt),
              date(h, a.finishedAt),
              fold(
                h,
                'Inspect',
                h.p.children(a.errorMessage ?? 'No errors recorded.'),
                code(h, a.id),
                a.r2Key && code(h, a.r2Key),
              ),
            ]),
          },
        ),
        ctx.user.role === 'admin' &&
          section(
            h,
            'Stale uploads',
            ...['true', 'false'].map((mode) =>
              fold(
                h,
                mode === 'true' ? 'Preview cleanup' : 'Run cleanup',
                form(
                  h,
                  'cleanupPublishAttempts',
                  mode === 'true' ? 'Preview' : 'Clean up uploads',
                  {
                    values: { dryRun: mode },
                    controls: [
                      field(h, 'olderThanSeconds', 'Minimum age in seconds', {
                        value: '3600',
                        type: 'number',
                      }),
                      field(h, 'limit', 'Maximum attempts', { value: '50', type: 'number' }),
                    ],
                    danger: mode === 'false',
                  },
                ),
              ),
            ),
          ),
      ),
  };
});
