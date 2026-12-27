import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Fine-grained authorization grants assigned to tokens.
 *
 * Each row grants one action against one target type and target value, allowing authorization code
 * to answer questions such as "can this token publish package `@scope/name`?" without embedding
 * policy in the token itself.
 */
export const tokenScopes = table(
  'npm_token_scopes',
  {
    /**
     * Token receiving the scope grant.
     *
     * Scope rows cascade with token deletion so stale grants cannot survive credential removal.
     */
    tokenId: Schema.String,

    /**
     * Entity class the scope applies to.
     *
     * Examples include package, scope, token, or registry administration surfaces.
     */
    entity: Schema.String,

    /**
     * Action allowed for the entity and target.
     *
     * This is intentionally text so authorization can grow from simple actions like read/publish
     * into admin verbs without schema churn.
     */
    action: Schema.String,

    /**
     * Entity-specific target value.
     *
     * For package permissions this can be an exact package name or a wildcard/scope pattern
     * interpreted by authorization code.
     */
    target: Schema.String,

    /**
     * Unix timestamp for when the scope grant was created.
     *
     * Audit and policy-review tools can use this to understand when access was delegated.
     */
    createdAt: Schema.Int,
  },
  ['createdAt'],
);
