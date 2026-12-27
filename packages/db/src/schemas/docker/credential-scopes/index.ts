import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Fine-grained Docker credential grants.
 */
export const dockerCredentialScopes = table(
  'docker_credential_scopes',
  {
    /**
     * Source credential receiving the scope grant.
     */
    credentialId: Schema.String,

    /**
     * Scope entity, matching Docker bearer token scope grammar.
     */
    entity: Schema.Literals(['repository', 'registry']),

    /**
     * Allowed action for the entity and target.
     */
    action: Schema.Literals(['pull', 'push', 'delete', 'catalog', 'admin']),

    /**
     * Repository name, namespace glob, or registry-wide `*` target.
     */
    target: Schema.String,

    /**
     * Unix timestamp for when the scope was granted.
     */
    createdAt: Schema.Int,
  },
  ['entity', 'createdAt'],
);
