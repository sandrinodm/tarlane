import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Dashboard-managed npm organizations.
 *
 * An organization slug owns the matching npm package scope. For example, slug `acme` owns packages
 * whose names start with `@acme/`.
 */
export const organizations = table(
  'npm_organizations',
  {
    id: Schema.String,
    slug: Schema.String,
    scope: Schema.String,
    displayName: Schema.String,
    description: Schema.NullOr(Schema.String),
    status: Schema.Literals(['active', 'archived']),
    createdAt: Schema.Int,
    updatedAt: Schema.Int,
  },
  ['status', 'createdAt', 'updatedAt'],
);
