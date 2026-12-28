import type { Fields } from '@/ui/elements.ts';

import {
  buildWorkloadClaims,
  emptyWorkloadFormValues,
  vercelEnvironmentOptions,
  workloadLabels,
} from '@/features/workloads/claims.ts';
import { invalid } from '@/server/runtime/errors.server.ts';

/**
 * Convert the controls for a workload to the same provider-specific claims used by the issuer.
 */
function workloadInput(fields: Fields) {
  const provider = fields.provider;
  if (
    provider !== 'github' &&
    provider !== 'gitlab' &&
    provider !== 'circleci' &&
    provider !== 'vercel'
  ) {
    throw invalid('Choose a provider.');
  }

  const draft = emptyWorkloadFormValues(provider);
  for (const key of Object.keys(draft)) {
    if (key !== 'provider' && typeof fields[key] === 'string') {
      Object.assign(draft, { [key]: fields[key] });
    }
  }

  draft.vercelEnvironments = vercelEnvironmentOptions
    .filter(({ value }) => fields[value] === 'true')
    .map(({ value }) => value);
  const common = {
    name: fields.name,
    description: fields.description,
    readTokenTtlSeconds: Number(fields.readTokenTtlMinutes) * 60,
    claims: buildWorkloadClaims(draft),
  };
  const labels = workloadLabels(draft);
  // The form submits every selector, so an edit without the rendered revision is treated as stale.
  return fields.workloadId
    ? { ...common, workloadId: fields.workloadId, revision: fields.revision ?? '', labels }
    : { ...common, provider, ...labels };
}

/**
 * A deleted upstream is omitted. Preserve the masked URL for unchanged providers.
 */
function registryInput(fields: Fields, values: URLSearchParams) {
  const upstreams = values.getAll('upstream').flatMap((index) => {
    /**
     * Read the control for this upstream only.
     */
    const get = (name: string) => fields[index + '.' + name] ?? '';
    if (get('remove') || (!get('id') && !get('url') && index === 'new')) {
      return [];
    }

    return [
      {
        id: get('id'),
        name: get('name'),
        url: get('url'),
        enabled: get('enabled') === 'true',
        sortOrder: Number(get('sortOrder')),
        requestTimeoutMs: Number(get('requestTimeoutMs')),
        onError: get('onError'),
        scopes: get('scopes')
          .split(/[\s,]+/u)
          .filter(Boolean),
      },
    ];
  });
  return {
    enabled: fields.enabled === 'true',
    minReleaseAgeSeconds: Number(fields.minReleaseAgeSeconds),
    upstreams,
  };
}

/**
 * A read grant cannot carry write permissions.
 */
function grantInput(data: Fields) {
  const { allowPublish, allowStage, allowDistTag, ...grant } = data;
  return grant.permission === 'read'
    ? grant
    : {
        ...grant,
        actions: {
          allowPublish: allowPublish === 'true',
          allowStage: allowStage === 'true',
          allowDistTag: allowDistTag === 'true',
        },
      };
}

/**
 * Cleanup is a preview until explicitly confirmed.
 */
function cleanupInput(fields: Fields) {
  const action = 'cleanupPublishAttempts';
  const dryRun = fields.dryRun !== 'false';
  if (!dryRun && fields.confirm !== action) {
    throw invalid('Confirm cleanup to continue.');
  }

  return {
    dryRun,
    limit: Number(fields.limit),
    olderThanSeconds: Number(fields.olderThanSeconds),
  };
}

/**
 * Transform browser strings to the typed inputs accepted by the application services.
 */
export function payload(action: string, fields: Fields, values: URLSearchParams) {
  const {
    action: _action,
    confirm: _confirm,
    intent: _intent,
    resource: _resource,
    ...data
  } = fields;
  const expiresInDays = fields.expiresInDays ? Number(fields.expiresInDays) : null;
  switch (action) {
    case 'createToken':
      return {
        ...data,
        expiresInDays,
        permissions: values.getAll('permissions'),
        scopeTarget: fields.scopeType === 'all' ? null : fields.scopeTarget,
      };
    case 'createUserToken':
      return { ...data, expiresInDays, readonly: fields.readonly === 'true' };
    case 'createDockerCredential':
      return {
        ...data,
        expiresInDays,
        actions: values.getAll('actions'),
        catalog: fields.catalog === 'true',
      };
    case 'updateNpmPassthroughSettings':
      return registryInput(fields, values);
    case 'createWorkload':
    case 'updateWorkload':
      return workloadInput(fields);
    case 'setWorkloadEnabled':
      return { ...data, enabled: fields.enabled === 'true' };
    case 'createWorkloadGrant':
    case 'updateWorkloadGrant': {
      return grantInput(data);
    }
    case 'cleanupPublishAttempts': {
      return cleanupInput(fields);
    }
    default:
      return data;
  }
}
