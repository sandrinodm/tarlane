import { it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing';

import { PageFinder } from './finder.ts';

it.effect('filters visible links by section and title and announces empty results', () =>
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(PageFinder, {
      links: [
        { label: 'npm / Tokens', href: '/npm/tokens' },
        { label: 'Docker / Tokens', href: '/docker/tokens' },
      ],
    });
    const field = HtmlLocator.role('searchbox', { name: 'Find a page' });
    scene.type(field, 'tok  NPM').expect(HtmlLocator.role('navigation')).toHaveText('npm / Tokens');
    scene.type(field, 'missing').expect(HtmlLocator.role('status')).toHaveText('No matching pages');
  }),
);
