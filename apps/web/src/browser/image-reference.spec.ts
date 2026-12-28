import { it } from '@effect/vitest';
import { Effect } from 'effect';
import { Component } from 'effect/ui';
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing';

import { ApplyImage } from './commands.ts';
import { ImageReference } from './image-reference.ts';

it.effect('accepts a tagged local image and rejects shell syntax in Docker examples', () =>
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(ImageReference, { initialImage: 'team/api:latest' });
    const input = HtmlLocator.label('Local image and tag');
    const apply = HtmlLocator.role('button', { name: 'Update commands' });
    const status = HtmlLocator.role('status');
    scene
      .type(input, 'web:v1; echo hi')
      .click(apply)
      .expect(status)
      .toHaveText('Enter a lowercase repository and a tag, such as team/api:latest.');
    scene
      .type(input, 'team/web:v2')
      .click(apply)
      .expectExact(ApplyImage.make({ image: 'team/web:v2' }))
      .resolve(ApplyImage, Component.noop)
      .expect(status)
      .toHaveText('Commands updated for team/web:v2.');
  }),
);
