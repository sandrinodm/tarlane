import type { H } from '@/ui/document.ts';
import type { Context, Load, Screen } from '@/ui/elements.ts';

import { dockerPeople, grantUser, people } from '@/features/access/components.ts';
import { getUserDockerGrantsHandler } from '@/features/access/docker/operations.server.ts';
import { getUserPublishGrantsHandler } from '@/features/access/publish/operations.server.ts';
import { tokenFields, tokenState } from '@/features/tokens/components.ts';
import { prefixedId } from '@/server/ids.server.ts';
import { NotFound } from '@/server/runtime/errors.server.ts';
import {
  code,
  date,
  facts,
  field,
  fold,
  form,
  link,
  path,
  pick,
  rows,
  section,
  selectedTab,
  state,
  tabs,
  toggle,
} from '@/ui/elements.ts';
import { Effect } from 'effect';

import type { User } from './model.ts';

import { getUserDetailHandler, getUserManagementHandler } from './operations.server.ts';

/**
 * User directory. Private fields are only loaded by the service for the user or an administrator.
 */
export const users = Effect.fn('Dashboard.users')(function* (ctx: Context): Load<Screen> {
  const result = yield* getUserManagementHandler();
  return {
    title: 'Users',
    draw: (h) =>
      h.div.children(
        ctx.user.role === 'admin' &&
          fold(
            h,
            'Invite a user',
            form(h, 'createUser', 'Allow sign-in', {
              values: {},
              controls: [
                h.small.children(
                  'Allow this verified email to sign in. Share the dashboard URL with the user.',
                ),
                field(h, 'email', 'Email', { value: '', type: 'email' }),
                field(h, 'displayName', 'Display name', {
                  value: '',
                  type: 'text',
                  required: false,
                }),
                pick(h, 'role', 'Role', {
                  choices: [
                    ['member', 'Member'],
                    ['admin', 'Administrator'],
                  ],
                }),
              ],
            }),
          ),
        rows(h, 'users', ['User', 'Role', 'Linked identities', 'Active sessions', 'Last seen'], {
          body: result.users.map((u) => [
            h.div.children(
              link(h, path('/users', u.id), u.displayName ?? u.email),
              u.displayName && h.small.children(u.email),
            ),
            u.role,
            String(u.identityCount),
            String(u.activeSessionCount),
            date(h, u.lastSeenAt),
          ]),
        }),
      ),
  };
});

/**
 * Profile fields, linked identities and role changes for the selected account.
 */
function account(h: H, u: User, admin: boolean, self: boolean) {
  const target = { userId: u.id };
  return h.div.children(
    section(
      h,
      'Profile',
      form(h, 'updateUserProfile', 'Save profile', {
        values: target,
        controls: [
          field(h, 'displayName', 'Display name', {
            value: u.displayName ?? '',
            type: 'text',
            required: false,
          }),
          admin
            ? field(h, 'email', 'Email', { value: u.email, type: 'email' })
            : h.input.attrs({ type: 'hidden', name: 'email', value: u.email }),
        ],
      }),
    ),
    section(
      h,
      'Sign-in identities',
      rows(h, 'identities', ['Provider', 'Email', 'Last updated', 'Actions'], {
        body: u.identities.map((i) => [
          i.provider,
          i.email,
          date(h, i.updatedAt),
          fold(
            h,
            'Inspect',
            code(h, i.providerClaims),
            admin &&
              form(h, 'unlinkUserIdentity', 'Unlink identity', {
                values: { identityId: i.id },
                controls: [],
                danger: true,
              }),
          ),
        ]),
      }),
    ),
    admin &&
      !self &&
      fold(
        h,
        'Administration',
        form(h, 'updateUserRole', 'Save role', {
          values: target,
          controls: [
            pick(h, 'role', 'Role', {
              choices: [
                ['member', 'Member'],
                ['admin', 'Administrator'],
              ],
              value: u.role,
            }),
          ],
          danger: true,
        }),
        form(h, 'deleteUser', 'Delete user', { values: target, controls: [], danger: true }),
      ),
  );
}

/**
 * Show durable token masks and the one-time issue form.
 */
function personalTokens(
  h: H,
  u: User,
  admin: boolean,
  { now, issuanceId }: { now: number; issuanceId: string },
) {
  const target = { userId: u.id };
  return h.div.children(
    fold(
      h,
      'New npm token',
      form(h, 'createUserToken', 'Create token', {
        values: target,
        controls: [
          ...tokenFields(h, issuanceId),
          field(h, 'packageTarget', 'Package · optional', {
            value: '',
            type: 'text',
            required: false,
          }),
          admin
            ? toggle(h, 'readonly', 'Read only', { checked: true })
            : h.input.attrs({ type: 'hidden', name: 'readonly', value: 'true' }),
        ],
      }),
      !admin &&
        h.p.children(
          'Tokens created here are read only. To publish to packages or organizations you have access to, use the npm tokens page. ',
          link(h, '/npm/tokens', 'Create a publishing token →'),
        ),
    ),
    rows(h, 'tokens', ['Name', 'Mask', 'Access', 'Status', 'Last used', 'Actions'], {
      body: u.tokens.map((t) => [
        t.name,
        h.code.children(t.mask),
        t.grants.join(', '),
        tokenState(h, t, now),
        date(h, t.lastUsedAt),
        !t.revokedAt &&
          fold(
            h,
            'Revoke',
            form(h, 'revokeUserToken', 'Revoke token', {
              values: { ...target, tokenId: t.id },
              controls: [],
              danger: true,
            }),
          ),
      ]),
    }),
  );
}

/**
 * Profile, sessions, tokens and both permission models share one addressable user.
 */
export const profile = Effect.fn('Dashboard.profile')(function* (
  { url, user }: Context,
  userId: string,
  now: number,
): Load<Screen> {
  const u = yield* getUserDetailHandler(userId);
  if (!u) {
    return yield* new NotFound();
  }

  const target = { userId };
  const self = user.id === userId;
  const admin = user.role === 'admin';
  const manage = self || admin;
  const panels = ['profile', 'access', 'sessions', 'tokens'];
  const key = selectedTab(url, panels);
  const issuanceId = manage && key === 'tokens' ? yield* prefixedId('issue') : null;
  const [npm, docker] =
    manage && key === 'access'
      ? yield* Effect.all(
          [getUserPublishGrantsHandler(target), getUserDockerGrantsHandler(target)],
          { concurrency: 4 },
        )
      : [[], []];
  return {
    title: u.displayName ?? u.email,
    draw: (h) =>
      h.div.children(
        facts(h, {
          Email: u.email,
          Role: u.role,
          Joined: date(h, u.createdAt),
          'Last seen': date(h, u.lastSeenAt),
        }),
        manage && tabs(h, url, panels),
        manage && key === 'profile' && account(h, u, admin, self),
        manage &&
          key === 'access' &&
          h.div.children(
            admin && grantUser(h, userId),
            section(
              h,
              'npm',
              people(h, npm, () => admin),
            ),
            section(h, 'Docker', dockerPeople(h, docker)),
          ),
        manage &&
          key === 'sessions' &&
          rows(
            h,
            'sessions',
            [
              'IP address',
              'Status',
              'Started',
              'Last seen',
              'Idle expiry',
              'Absolute expiry',
              'Actions',
            ],
            {
              body: u.sessions.map((s) => [
                s.lastIp,
                state(h, s.status),
                date(h, s.createdAt),
                date(h, s.lastSeenAt),
                date(h, s.idleExpiresAt),
                date(h, s.absoluteExpiresAt),
                s.status === 'active' &&
                  fold(
                    h,
                    'Revoke',
                    form(h, 'revokeUserSession', 'Revoke session', {
                      values: { sessionId: s.id },
                      controls: [],
                      danger: true,
                    }),
                  ),
              ]),
            },
          ),
        issuanceId !== null && personalTokens(h, u, admin, { now, issuanceId }),
      ),
  };
});
