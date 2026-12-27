import { dockerCredentialScopes, dockerCredentials } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { parseRepositoryName } from '@tarlane/oci';
import { Effect } from 'effect';

/**
 * The actions a Docker token scope can name.
 */
export type DockerScopeAction = 'pull' | 'push' | 'delete' | 'catalog';

/**
 * One access entry of a Docker bearer token: a repository or the registry catalog, and the actions
 * it allows.
 */
export type DockerAccess = {
  /**
   * `repository` for a repository entry, `registry` for the catalog entry.
   */
  type: 'repository' | 'registry';

  /**
   * Repository name for a repository entry, `catalog` for the registry entry.
   */
  name: string;

  /**
   * Actions the entry allows; `*` allows every action.
   */
  actions: Array<DockerScopeAction | '*'>;
};

/**
 * A scope from a token request, before it is checked against the credential's grants.
 */
type ParsedScope = DockerAccess;

/**
 * One stored grant row: what kind of entity it covers, the action, and the target.
 */
type CredentialGrant = {
  /**
   * `repository` or `registry`, the kind of entity the grant covers.
   */
  entity: string;

  /**
   * The action the grant allows, or `admin` for every action.
   */
  action: string;

  /**
   * The repository name, namespace glob such as `team/*`, or `catalog` for the registry.
   */
  target: string;
};

/**
 * A scope string has three colon-separated parts: type, name and comma-separated actions.
 */
const SCOPE_PART_COUNT = 3;

/**
 * Actions a repository scope can name, which is also what `*` stands for.
 */
const REPOSITORY_ACTIONS: ReadonlyArray<DockerScopeAction> = ['pull', 'push', 'delete'];

/**
 * Maximum number of raw comma-separated action tokens accepted in one scope string.
 */
const MAX_SCOPE_ACTION_TOKENS = 16;

/**
 * Formats a Docker repository scope string, such as `repository:team/api:pull,push`.
 */
export function scopeString(repository: string, actions: Array<DockerScopeAction>): string {
  return `repository:${repository}:${actions.join(',')}`;
}

/**
 * Parses Docker token-service scope strings. Returns null for anything that is not a valid
 * repository or registry scope.
 */
export function parseScope(value: string): ParsedScope | null {
  const parts = value.split(':');
  if (parts.length !== SCOPE_PART_COUNT) {
    return null;
  }

  const [type, name, actionsText] = parts;
  if (type === undefined || name === undefined || actionsText === undefined) {
    return null;
  }

  const rawTokens = actionsText.split(',');
  if (rawTokens.length > MAX_SCOPE_ACTION_TOKENS) {
    return null;
  }

  const actions = [...new Set(rawTokens.map((action) => action.trim()).filter(Boolean))];
  if (actions.length === 0) {
    return null;
  }

  if (type === 'repository') {
    // Some clients ask for every action as `*`; the grants decide which of them they get.
    const expanded = [
      ...new Set(
        actions.flatMap((action): ReadonlyArray<string> =>
          action === '*' ? REPOSITORY_ACTIONS : [action],
        ),
      ),
    ];
    if (parseRepositoryName(name) === null || !expanded.every(isRepositoryAction)) {
      return null;
    }

    return { type, name, actions: expanded };
  }

  if (type === 'registry') {
    if (name !== 'catalog') {
      return null;
    }

    if (!actions.every((action) => action === '*' || action === 'catalog')) {
      return null;
    }

    return { type, name, actions };
  }

  return null;
}

/**
 * Intersects requested Docker token scopes with credential grants. Unknown credentials and scopes
 * without a matching grant yield no access; admin credentials get every requested scope.
 */
export const grantedAccessForScopes = Effect.fn('grantedAccessForScopes')(function* (
  credentialId: string,
  requestedScopes: Array<string>,
) {
  const requested = mergeParsedScopes(requestedScopes);
  if (requested.length === 0) {
    return [] as Array<DockerAccess>;
  }

  const database = yield* Database;
  const credential = yield* database.query('dockerCredentials.kind', (db) =>
    Sql.first(
      { kind: dockerCredentials.fields.kind },
      db`SELECT "docker_credentials"."kind"
FROM "docker_credentials"
WHERE "docker_credentials"."id" = ${credentialId} LIMIT ${1}`,
    ),
  );
  if (credential === undefined) {
    return [] as Array<DockerAccess>;
  }

  if (credential.kind === 'admin') {
    return requested.map((scope): DockerAccess => ({ ...scope }));
  }

  const grants = yield* queryRepositoryAndRegistryGrants(credentialId);
  return accessFromGrants(requested, grants);
});

/**
 * Checks whether bearer token access satisfies a required repository scope.
 */
export function hasRequiredAccess(
  access: Array<DockerAccess>,
  repository: string,
  requiredActions: Array<DockerScopeAction>,
): boolean {
  return requiredActions.every((requiredAction) =>
    access.some((entry) => {
      if (entry.type !== 'repository') {
        return false;
      }

      if (entry.name !== repository && entry.name !== '*') {
        return false;
      }

      return entry.actions.includes('*') || entry.actions.includes(requiredAction);
    }),
  );
}

/**
 * Checks whether bearer token access satisfies a registry catalog scope.
 */
export function hasRequiredRegistryAccess(
  access: Array<DockerAccess>,
  action: DockerScopeAction,
): boolean {
  return access.some((entry) => {
    if (entry.type !== 'registry') {
      return false;
    }

    if (entry.name !== 'catalog' && entry.name !== '*') {
      return false;
    }

    return entry.actions.includes('*') || entry.actions.includes(action);
  });
}

/**
 * Loads the repository and registry grants stored for one credential.
 */
const queryRepositoryAndRegistryGrants = Effect.fnUntraced(function* (credentialId: string) {
  const database = yield* Database;
  return yield* database.query('dockerCredentialScopes.list', (db) =>
    Sql.rows(
      {
        entity: dockerCredentialScopes.fields.entity,
        action: dockerCredentialScopes.fields.action,
        target: dockerCredentialScopes.fields.target,
      },
      db`SELECT "docker_credential_scopes"."entity", "docker_credential_scopes"."action", "docker_credential_scopes"."target"
FROM "docker_credential_scopes"
WHERE (("docker_credential_scopes"."credential_id" = ${credentialId}) AND ((("docker_credential_scopes"."entity" = ${'repository'}) OR ("docker_credential_scopes"."entity" = ${'registry'}))))`,
    ),
  );
});

/**
 * Parses and merges requested scope strings by `(type, name)`, deduplicating repeated scopes and
 * combining their action sets.
 */
function mergeParsedScopes(values: ReadonlyArray<string>): Array<ParsedScope> {
  const byTarget = new Map<string, ParsedScope>();
  for (const value of values) {
    const scope = parseScope(value);
    if (scope === null) {
      continue;
    }

    const key = `${scope.type}:${scope.name}`;
    const existing = byTarget.get(key);
    if (existing === undefined) {
      byTarget.set(key, { type: scope.type, name: scope.name, actions: [...scope.actions] });
    } else {
      existing.actions = [...new Set([...existing.actions, ...scope.actions])];
    }
  }

  return [...byTarget.values()];
}

/**
 * Keeps the part of each requested scope that some grant allows. A registry scope is kept whole
 * when a catalog grant exists; a repository scope keeps only the actions it is granted.
 */
function accessFromGrants(
  requested: Array<ParsedScope>,
  grants: Array<CredentialGrant>,
): Array<DockerAccess> {
  const access: Array<DockerAccess> = [];
  for (const scope of requested) {
    if (scope.type === 'registry') {
      if (canCatalog(grants)) {
        access.push({ type: 'registry', name: scope.name, actions: ['*'] });
      }

      continue;
    }

    const actions = scope.actions.filter(
      (action): action is DockerScopeAction =>
        action !== '*' && grants.some((grant) => grantAllows(grant, scope.name, action)),
    );
    if (actions.length > 0) {
      access.push({ type: 'repository', name: scope.name, actions });
    }
  }

  return access;
}

/**
 * Checks whether a scope action applies to repositories.
 */
function isRepositoryAction(action: string): action is DockerScopeAction {
  return REPOSITORY_ACTIONS.some((known) => known === action);
}

/**
 * Checks whether a grant set includes the registry catalog.
 */
function canCatalog(grants: Array<CredentialGrant>): boolean {
  return grants.some(
    (grant) =>
      grant.entity === 'registry' &&
      (grant.target === 'catalog' || grant.target === '*') &&
      (grant.action === 'catalog' || grant.action === 'admin'),
  );
}

/**
 * Checks whether one grant allows an action on a repository. An `admin` action covers every action
 * on the granted target.
 */
function grantAllows(
  grant: CredentialGrant,
  repository: string,
  action: DockerScopeAction,
): boolean {
  if (grant.entity !== 'repository') {
    return false;
  }

  if (grant.action !== action && grant.action !== 'admin') {
    return false;
  }

  return targetMatchesRepository(grant.target, repository);
}

/**
 * Checks whether a grant target names a repository. `*` matches every repository, and `team/*`
 * matches every repository in the `team` namespace.
 */
function targetMatchesRepository(target: string, repository: string): boolean {
  if (target === '*') {
    return true;
  }

  if (target.endsWith('/*')) {
    const prefix = target.slice(0, -1);
    return repository.startsWith(prefix);
  }

  return target === repository;
}
