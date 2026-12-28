import { it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing';
import { Select } from 'effect/ui/kit';
import { Locator } from 'effect/ui/testing';

import { RegistrySelect } from './select.ts';

it.effect('keeps a required choice empty until an option is picked', () =>
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(RegistrySelect, {
      instance: 'choice-1',
      label: 'Member',
      name: 'userId',
      initialValue: null,
      placeholder: 'Select member',
      items: [
        { value: 'usr_a', label: 'a@example.test' },
        { value: 'usr_b', label: 'b@example.test' },
      ],
    });
    const trigger = HtmlLocator.role('combobox', { name: 'Member' });
    scene.expect(trigger).toHaveText('Select member');
    scene.childEmit(Select, 'choice-1', { _tag: 'Picked', value: 'usr_b', reason: 'item-press' });
    scene.expect(trigger).toHaveText('b@example.test');
  }),
);

it.effect('shows the current grant and applies the picked role', () =>
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(RegistrySelect, {
      instance: 'choice-1',
      label: 'Role',
      name: 'role',
      initialValue: 'owner',
      items: [
        { value: 'maintainer', label: 'Maintainer' },
        { value: 'owner', label: 'Owner' },
      ],
    });
    const trigger = HtmlLocator.role('combobox', { name: 'Role' });
    scene.expect(trigger).toHaveText('Owner');
    scene.childEmit(Select, 'choice-1', { _tag: 'RequestedOpen', reason: 'trigger-press' });
    scene.childEmit(Select, 'choice-1', { _tag: 'RequestedClose', reason: 'escape-key' });
    scene.expect(trigger).toHaveText('Owner');
    scene.childEmit(Select, 'choice-1', {
      _tag: 'Picked',
      value: 'maintainer',
      reason: 'item-press',
    });
    scene.expect(trigger).toHaveText('Maintainer');
  }),
);

it.effect('submits the picked id under the field name and requires a choice', () =>
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(RegistrySelect, {
      instance: 'choice-1',
      label: 'Member',
      name: 'userId',
      initialValue: null,
      placeholder: 'Select member',
      items: [{ value: 'usr_a', label: 'a@example.test' }],
    });
    const submitted = Locator.attr('name', 'userId');
    scene.expect(submitted).toHaveAttribute('required');
    scene.expect(submitted).toHaveValue('');
    scene.childEmit(Select, 'choice-1', { _tag: 'Picked', value: 'usr_a', reason: 'item-press' });
    scene.expect(submitted).toHaveValue('usr_a');
  }),
);
