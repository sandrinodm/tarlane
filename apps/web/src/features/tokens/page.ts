import type { Context, Load, Screen } from '@/ui/elements.ts';

import { getMyDockerAccessHandler } from '@/features/access/docker/operations.server.ts';
import { getMyPublishGrantsHandler } from '@/features/access/publish/operations.server.ts';
import { listDockerCredentialsHandler } from '@/features/tokens/docker/operations.server.ts';
import { listNpmTokensHandler } from '@/features/tokens/npm/operations.server.ts';
import { prefixedId } from '@/server/ids.server.ts';
import { date, facts, field, fold, form, link, pick, rows, toggle } from '@/ui/elements.ts';
import { cursor, older } from '@/ui/pagination.ts';
import { Effect } from 'effect';

import { tokenFields, tokenState } from './components.ts';

/**
 * Docker token grants and keyset pagination.
 */
export const dockerTokens = Effect.fn('Dashboard.dockerTokens')(function* (
  { url, user }: Context,
  now: number,
): Load<Screen> {
  const [page, access, issuanceId] = yield* Effect.all(
    [listDockerCredentialsHandler(cursor(url)), getMyDockerAccessHandler(), prefixedId('issue')],
    { concurrency: 4 },
  );
  const admin = user.role === 'admin';
  return {
    title: 'Docker tokens',
    draw: (h) =>
      h.div.children(
        fold(
          h,
          'New Docker token',
          form(h, 'createDockerCredential', 'Create token', {
            values: {},
            controls: [
              ...tokenFields(h, issuanceId),
              field(h, 'repositoryTarget', 'Repository, namespace/* or *', {
                value: '',
                type: 'text',
                required: false,
              }),
              !admin &&
                h.small.children(
                  'Writable targets · ',
                  [...access.repositories, ...access.namespaces.map((n) => n + '/*')].join(', ') ||
                    'none',
                ),
              h.small.children('Push and delete always include pull.'),
              toggle(h, 'actions', 'Pull', { checked: true, value: 'pull' }),
              toggle(h, 'actions', 'Push', { checked: false, value: 'push' }),
              access.deleteEnabled &&
                toggle(h, 'actions', 'Delete', { checked: false, value: 'delete' }),
              admin && toggle(h, 'catalog', 'List catalog'),
            ],
          }),
        ),
        link(h, '/docker/registry', 'Docker client setup ↗'),
        rows(
          h,
          'credentials',
          ['Name', 'Token', 'Grants', 'Status', 'Expires', 'Last used', 'Actions'],
          {
            body: page.credentials.map((t) => [
              fold(
                h,
                t.name,
                facts(h, {
                  Kind: t.kind,
                  Owner: t.ownerUserId,
                  Created: date(h, t.createdAt),
                  Revoked: date(h, t.revokedAt),
                }),
              ),
              h.code.children(t.mask),
              t.grants.join(', '),
              tokenState(h, t, now),
              date(h, t.expiresAt),
              date(h, t.lastUsedAt),
              !t.revokedAt &&
                (admin || t.ownerUserId === user.id) &&
                fold(
                  h,
                  'Revoke',
                  form(h, 'revokeDockerCredential', 'Revoke token', {
                    values: { credentialId: t.id },
                    controls: [],
                    danger: true,
                  }),
                ),
            ]),
          },
        ),
        older(h, url, page.hasMore, page.credentials.at(-1)),
      ),
  };
});

/**
 * Personal npm token creation, effective grant hints and revocation.
 */
export const npmTokens = Effect.fn('Dashboard.npmTokens')(function* (
  { url, user }: Context,
  now: number,
): Load<Screen> {
  const [page, access, issuanceId] = yield* Effect.all(
    [listNpmTokensHandler(cursor(url)), getMyPublishGrantsHandler(), prefixedId('issue')],
    { concurrency: 4 },
  );
  return {
    title: 'npm tokens',
    draw: (h) =>
      h.div.children(
        fold(
          h,
          'New npm token',
          form(h, 'createToken', 'Create token', {
            values: {},
            controls: [
              ...tokenFields(h, issuanceId),
              pick(h, 'scopeType', 'Scope', {
                choices: [
                  ['all', 'All packages'],
                  ['organization', 'Organization'],
                  ['package', 'Package'],
                ],
              }),
              field(h, 'scopeTarget', 'Organization scope or package name', {
                value: '',
                type: 'text',
                required: false,
              }),
              user.role !== 'admin' &&
                h.small.children(
                  'Publish targets · ',
                  [...access.packages, ...access.organizations.map((o) => o.scope)].join(', ') ||
                    'none',
                ),
              toggle(h, 'permissions', 'Read', { checked: true, value: 'read' }),
              toggle(h, 'permissions', 'Publish', { checked: false, value: 'publish' }),
            ],
          }),
        ),
        link(h, '/npm/registry', 'npm client setup ↗'),
        rows(
          h,
          'tokens',
          ['Name', 'Token', 'Owner', 'Grants', 'Status', 'Expires', 'Last used', 'Actions'],
          {
            body: page.tokens.map((t) => [
              fold(
                h,
                t.name,
                h.p.children(t.description),
                facts(h, {
                  Kind: t.kind,
                  Owner: t.ownerDisplayName ?? t.ownerEmail,
                  Created: date(h, t.createdAt),
                  Revoked: date(h, t.revokedAt),
                }),
              ),
              h.code.children(t.mask),
              t.ownerEmail,
              t.grants.join(', '),
              tokenState(h, t, now),
              date(h, t.expiresAt),
              date(h, t.lastUsedAt),
              !t.revokedAt &&
                (user.role === 'admin' || t.ownerUserId === user.id) &&
                fold(
                  h,
                  'Revoke',
                  form(h, 'revokeToken', 'Revoke token', {
                    values: { tokenId: t.id },
                    controls: [],
                    danger: true,
                  }),
                ),
            ]),
          },
        ),
        older(h, url, page.hasMore, page.tokens.at(-1)),
      ),
  };
});
