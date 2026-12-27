import { Effect } from 'effect';

import type { SettingsDiffResult } from '../policy/settings.ts';
import type { EffectiveSettings } from '../schemas.ts';

import { CliOperatorError } from '../errors.ts';
import { OperatorConsole } from '../services/console.ts';

/**
 * Refuses to open a private registry while no login provider is configured, because nobody can sign
 * in to manage it yet. A registry that is already public stays as recorded, so other changes to its
 * stage remain possible.
 */
export const assertPendingOnboardingPrivate = Effect.fnUntraced(function* (params: {
  readonly before: EffectiveSettings;
  readonly after: EffectiveSettings;
  readonly enabledProviders: ReadonlyArray<string>;
}): Effect.fn.Return<void, CliOperatorError> {
  const { before, after, enabledProviders } = params;
  const opensRegistry =
    (before.registryRequireAuth && !after.registryRequireAuth) ||
    (before.dockerRequireAuth && !after.dockerRequireAuth);
  if (enabledProviders.length === 0 && opensRegistry) {
    return yield* new CliOperatorError({
      reason: 'validation_failed',
      message:
        'Pending login onboarding must keep both registries private (registryRequireAuth=true and dockerRequireAuth=true).',
      guidance:
        'Configure a login provider now, or keep both registries private until onboarding finishes.',
    });
  }

  return undefined;
});

/**
 * Prints what an update changes on an existing stage before the operator confirms it: non-secret
 * settings, required operator secrets by name, and operational impact notices.
 */
export const printSettingsChanges = Effect.fnUntraced(function* (params: {
  readonly diff: SettingsDiffResult;
  readonly previousRequiredSecrets: ReadonlyArray<string>;
  readonly requiredSecrets: ReadonlyArray<string>;
}) {
  const console = yield* OperatorConsole;
  if (params.diff.changes.length === 0) {
    yield* console.writeOut('  Configuration diff: no non-secret setting changes.');
  } else {
    yield* console.writeOut('  Configuration changes:');
    for (const entry of params.diff.changes) {
      yield* console.writeOut(`    ${entry.field}: ${entry.before} -> ${entry.after}`);
    }
  }

  const added = params.requiredSecrets.filter(
    (name) => !params.previousRequiredSecrets.includes(name),
  );
  if (added.length > 0) {
    yield* console.writeOut(`  Operator secrets added: ${added.join(', ')}`);
  }

  const removed = params.previousRequiredSecrets.filter(
    (name) => !params.requiredSecrets.includes(name),
  );
  if (removed.length > 0) {
    yield* console.writeOut(`  Operator secrets removed: ${removed.join(', ')}`);
  }

  for (const notice of params.diff.impactNotices) {
    yield* console.writeOut(`  IMPACT: ${notice}`);
  }
});
