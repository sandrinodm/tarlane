import type { StackPlan } from 'alchemy/Alchemist';
import type { HttpClient } from 'effect/http';

import { Effect, Predicate } from 'effect';
import { FetchHttpClient, HttpClientRequest } from 'effect/http';

import type {
  EvaluatedPlan,
  PlannedResourceAction,
  PlannedResourceEntry,
} from '../policy/plan-safety.ts';
import type { ResolvedCloudflareTarget } from './auth.ts';

import { CliOperatorError, safeErrorMessage } from '../errors.ts';
import { CRITICAL_DATA_BINDINGS } from '../policy/plan-safety.ts';
import { compareAscii, sha256Hex } from './release-verify.ts';

/**
 * Default Cloudflare Worker name Alchemy uses for its account state store.
 */
const DEFAULT_STATE_STORE_SCRIPT = 'alchemy-state-store';

/**
 * Cloudflare API v4 base URL.
 */
const CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4';

/**
 * Checks whether the account's Alchemy state-store Worker exists without creating or upgrading it.
 * Only HTTP 404 means absent; redirects, auth denials, rate limits, and 5xx responses fail closed.
 */
export const liveStateStoreWorkerExists = Effect.fnUntraced(function* (
  client: HttpClient.HttpClient,
  target: ResolvedCloudflareTarget,
): Effect.fn.Return<boolean, CliOperatorError> {
  const headers = yield* target.getAuthHeaders;
  let request = HttpClientRequest.get(
    `${CLOUDFLARE_API_BASE}/accounts/${encodeURIComponent(target.accountId)}/workers/scripts/${DEFAULT_STATE_STORE_SCRIPT}/settings`,
  );
  for (const [key, value] of Object.entries(headers)) {
    request = HttpClientRequest.setHeader(request, key, value);
  }

  const response = yield* client.execute(request).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'manual' }),
    Effect.mapError(
      (error) =>
        new CliOperatorError({
          reason: 'state_error',
          message: `Could not check Cloudflare state store presence: ${safeErrorMessage(error, 'network error')}.`,
        }),
    ),
  );
  if (response.status >= 300 && response.status < 400) {
    return yield* new CliOperatorError({
      reason: 'state_error',
      message: `Cloudflare API returned unexpected redirect (${response.status}) while checking state store.`,
    });
  }

  if (response.status === 401 || response.status === 403) {
    return yield* new CliOperatorError({
      reason: 'auth_failed',
      message: `Cloudflare API denied access (HTTP ${response.status}) while checking state store.`,
    });
  }

  if (response.status === 404) {
    return false;
  }

  if (response.status >= 200 && response.status < 300) {
    return true;
  }

  return yield* new CliOperatorError({
    reason: 'state_error',
    message: `Cloudflare API returned HTTP ${response.status} while checking state store presence.`,
  });
});

/**
 * Minimal structural view of a native Alchemy plan binding entry.
 */
interface NativeBindingEntryLike {
  /**
   * Binding action (`create`, `update`, `delete`, `noop`).
   */
  readonly action?: string | undefined;

  /**
   * Binding stable identifier.
   */
  readonly sid?: string | undefined;

  /**
   * Optional binding payload carrying a `name`.
   */
  readonly data?: unknown;
}

/**
 * Minimal structural view of a native Alchemy plan resource node inspected for binding drift.
 */
interface NativePlanNodeLike {
  /**
   * Attached resource bindings on the planned node.
   */
  readonly bindings?: ReadonlyArray<NativeBindingEntryLike> | undefined;

  /**
   * Desired resource input properties.
   */
  readonly props?: unknown;

  /**
   * Previously persisted resource state, when updating or replacing.
   */
  readonly state?: { readonly props?: unknown } | undefined;
}

/**
 * Minimal structural view of a planned Alchemy stack needed to extract resource rows and detect
 * critical data binding changes without leaking private engine internals.
 */
interface InspectableStackPlan {
  /**
   * Serializable planned resource summaries from `Alchemist.StackPlan`.
   */
  readonly resources: ReadonlyArray<{
    readonly fqn: string;
    readonly logicalId: string;
    readonly resourceType: string;
    readonly action: string;
  }>;

  /**
   * Native engine plan maps keyed by FQN.
   */
  readonly native: {
    readonly resources: Readonly<Record<string, NativePlanNodeLike | undefined>>;
    readonly deletions: Readonly<Record<string, NativePlanNodeLike | undefined>>;
  };
}

/**
 * Reads a non-empty string property from an untyped value.
 */
function readStringProp(container: unknown, key: string): string | undefined {
  if (!Predicate.isObject(container) || !Predicate.hasProperty(container, key)) {
    return undefined;
  }

  const value = container[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Presence and non-secret identity snapshot of one critical Worker `env` binding.
 */
interface CriticalEnvBindingSnapshot {
  /**
   * Whether the binding key exists on the resource's `env`.
   */
  readonly present: boolean;

  /**
   * Comparable identity token when the value exposes one.
   */
  readonly identity?: string | undefined;
}

/**
 * Reads a comparable identity string for one named critical binding inside a resource's
 * `props.env`.
 */
function readCriticalEnvBinding(props: unknown, key: string): CriticalEnvBindingSnapshot {
  if (!Predicate.isObject(props) || !Predicate.hasProperty(props, 'env')) {
    return { present: false };
  }

  const env = props.env;
  if (!Predicate.isObject(env) || !Predicate.hasProperty(env, key)) {
    return { present: false };
  }

  return { present: true, identity: bindingValueIdentity(env[key]) };
}

/**
 * Maps Alchemy's `PlannedResource` action string into our normalized `PlannedResourceAction`.
 */
function normalizeAction(action: string): PlannedResourceAction {
  switch (action) {
    case 'create':
    case 'update':
    case 'replace':
    case 'delete':
    case 'noop':
    case 'adopted':
    case 'orphaned':
      return action;
    default:
      return 'update';
  }
}

/**
 * Extracts a comparable non-secret identity token for one Worker `env` binding value.
 */
function bindingValueIdentity(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }

  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return `primitive:${sha256Hex(new TextEncoder().encode(String(value))).slice(0, 16)}`;
  }

  if (!Predicate.isObject(value)) {
    return undefined;
  }

  const keys = [
    'databaseId',
    'bucketName',
    'dataset',
    'fqn',
    'FQN',
    'logicalId',
    'LogicalId',
    'id',
  ];
  const parts: Array<string> = [];
  for (const key of keys) {
    const str = readStringProp(value, key);
    if (str !== undefined) {
      parts.push(`${key}=${str}`);
    }
  }

  return parts.length > 0 ? parts.join('&') : undefined;
}

/**
 * Collects changed critical binding names reported on a native node's `bindings` array.
 */
function collectBindingNodeChanges(nativeNode: NativePlanNodeLike, changed: Set<string>): void {
  for (const entry of nativeNode.bindings ?? []) {
    if (entry.action === undefined || entry.action === 'noop') {
      continue;
    }

    const sid = entry.sid ?? '';
    const dataName = readStringProp(entry.data, 'name');
    for (const critical of CRITICAL_DATA_BINDINGS) {
      if (
        dataName === critical ||
        sid === critical ||
        sid.endsWith(`:${critical}`) ||
        sid.includes(`.${critical}`)
      ) {
        changed.add(critical);
      }
    }
  }
}

/**
 * Collects critical binding identity changes between a native node's `state.props.env` and
 * `props.env`.
 */
function collectEnvPropChanges(nativeNode: NativePlanNodeLike, changed: Set<string>): void {
  const oldProps = nativeNode.state?.props;
  if (oldProps === undefined) {
    return;
  }

  for (const critical of CRITICAL_DATA_BINDINGS) {
    const prev = readCriticalEnvBinding(oldProps, critical);
    if (!prev.present) {
      continue;
    }

    const next = readCriticalEnvBinding(nativeNode.props, critical);
    if (!next.present) {
      changed.add(critical);
      continue;
    }

    if (
      prev.identity !== undefined &&
      next.identity !== undefined &&
      prev.identity !== next.identity
    ) {
      changed.add(critical);
    }
  }
}

/**
 * Inspects a native Alchemy resource plan node for changes to critical data or generated-secret
 * bindings (`DB`, `BUCKET`, `SESSION_SECRET`, `OIDC_REPLAY_HASH_SECRET`).
 */
function detectChangedCriticalBindings(
  nativeNode: NativePlanNodeLike | undefined,
): ReadonlyArray<string> | undefined {
  if (nativeNode === undefined) {
    return undefined;
  }

  const changed = new Set<string>();
  collectBindingNodeChanges(nativeNode, changed);
  collectEnvPropChanges(nativeNode, changed);
  return changed.size > 0 ? [...changed].toSorted(compareAscii) : undefined;
}

/**
 * Converts an `Alchemist.StackPlan` into normalized `PlannedResourceEntry` rows including native
 * critical data binding drift detection.
 */
export function extractPlannedResourceEntries(
  stackPlan: InspectableStackPlan,
): ReadonlyArray<PlannedResourceEntry> {
  const nativeResources = stackPlan.native.resources;
  const nativeDeletions = stackPlan.native.deletions;
  return stackPlan.resources.map((resource): PlannedResourceEntry => {
    const nativeNode = nativeResources[resource.fqn] ?? nativeDeletions[resource.fqn];
    const changedBindings = detectChangedCriticalBindings(nativeNode);
    if (changedBindings !== undefined) {
      return {
        logicalId: resource.logicalId,
        resourceType: resource.resourceType,
        action: normalizeAction(resource.action),
        changedBindings,
      };
    }

    return {
      logicalId: resource.logicalId,
      resourceType: resource.resourceType,
      action: normalizeAction(resource.action),
    };
  });
}

/**
 * Counts what a plan does to cloud resources. Alchemy also counts the removal of a stack action
 * (`SeedAdminUser`) as a deletion, but that only drops its saved state.
 */
export function summarizeStackPlan(
  stackPlan: Pick<StackPlan, 'native' | 'summary'>,
): EvaluatedPlan['summary'] {
  const removedActions = Object.values(stackPlan.native.actionDeletions).filter(
    (node) => node !== undefined,
  );
  return { ...stackPlan.summary, delete: stackPlan.summary.delete - removedActions.length };
}
