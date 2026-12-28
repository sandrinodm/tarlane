import { renderPage } from '@/ui/document.ts';
import { it } from '@effect/vitest';
import { Effect } from 'effect';
import { describe, expect, vi } from 'vite-plus/test';

import { readme } from './readme.ts';

describe('package README rendering', () => {
  it.effect(
    'treats island directives as plain text without warning or growing the warned set',
    () =>
      Effect.gen(function* () {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const html = yield* renderPage((h) =>
          readme(
            h,
            [
              '# Hello',
              '',
              'Inline :UniqueIslandAlpha[label]{foo="bar"} text.',
              '',
              '::UniqueBlockIslandBeta',
            ].join('\n'),
          ),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              warnSpy.mockRestore();
            }),
          ),
        );

        expect(warnSpy).not.toHaveBeenCalled();
        expect(html).toContain('UniqueIslandAlpha');
        expect(html).toContain('UniqueBlockIslandBeta');
      }),
  );
});
