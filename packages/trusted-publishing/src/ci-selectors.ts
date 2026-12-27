import { Predicate } from 'effect';

import type { NormalizedWorkloadConfig } from './types.ts';

/**
 * Rejects control characters and Unicode line separators in generated CI lines.
 */
const UNSAFE_CI_LINE = /[\p{Cc}\u2028\u2029]/u;

/**
 * Whether a filename or other label can appear verbatim on one CI comment line.
 */
export function isSafeCiComment(value: string): boolean {
  return value.length > 0 && !UNSAFE_CI_LINE.test(value);
}

/**
 * Whether the environment can be rendered without triggering CI expansion.
 */
export function isLiteralCiEnvironment(provider: 'github' | 'gitlab', value: string): boolean {
  return (
    isSafeCiComment(value) &&
    value.trim().length > 0 &&
    (provider === 'github' ? !value.includes('${{') : !value.includes('$'))
  );
}

/**
 * Whether a `{ file }` selector can match a workflow claim. The claim puts `@` or `#` and a git ref
 * after the file path, so a selector with either is ambiguous, and the path is relative with
 * forward slashes.
 */
export function isSafeFileSelector(file: string): boolean {
  return file.length > 0 && !/[@#\\]/u.test(file) && !file.startsWith('/');
}

/**
 * Checks newly written selectors without changing how stored claims are matched.
 */
export function ciSelectorProblem(config: NormalizedWorkloadConfig): string | null {
  const { provider, claims } = config;
  if (provider !== 'github' && provider !== 'gitlab') {
    return null;
  }

  const environment = claims.environment;
  if (typeof environment === 'string' && !isLiteralCiEnvironment(provider, environment)) {
    return 'Environment must be a literal single-line name without CI expressions.';
  }

  const workflow = claims[provider === 'github' ? 'workflow_ref' : 'ci_config_ref_uri'];
  const file = Predicate.hasProperty(workflow, 'file') ? workflow.file : undefined;
  const selector = file ?? workflow;
  if (typeof selector === 'string' && !isSafeCiComment(selector)) {
    return 'Workflow selector must fit on a single line.';
  }

  if (typeof file === 'string' && !isSafeFileSelector(file)) {
    return 'Workflow file must be a relative path without @, # or backslashes.';
  }

  return null;
}
