import type { Load, Screen } from '@/ui/elements.ts';

import { getAuthProviderConfigHandler } from '@/features/login/operations.server.ts';
import { link, wordmark } from '@/ui/elements.ts';
import { Effect } from 'effect';

/**
 * Shared guidance for missing or stale login state.
 */
const SESSION_EXPIRED_MESSAGE = 'Your sign-in session expired. Start again.';

/**
 * Public explanations for recognized provider failures.
 */
const loginErrorMessages = new Map<string, string>([
  ['unknown_user', 'This account is not approved for access. Ask an administrator to invite you.'],
  [
    'identity_conflict',
    'This sign-in account is not linked to your user. ' +
      'Ask an administrator if you need to switch accounts.',
  ],
  [
    'email_mismatch',
    'Your sign-in email no longer matches your user. Try again, or contact an administrator.',
  ],
  [
    'email_not_verified',
    'Your sign-in provider did not confirm your email address. Verify it and try again.',
  ],
  ['connection_not_allowed', 'This sign-in method is not allowed for this dashboard.'],
  ['callback_failed', 'Sign in could not be completed. Try again, or contact an administrator.'],
  ['missing_oauth_state', SESSION_EXPIRED_MESSAGE],
  ['invalid_oauth_state', SESSION_EXPIRED_MESSAGE],
]);

/**
 * Public provider selection with only configured providers offered.
 */
export const login = Effect.fn('Dashboard.login')(function* (url: URL): Load<Screen> {
  const config = yield* getAuthProviderConfigHandler();
  const labels = {
    github: 'GitHub',
    google: 'Google',
    auth0: 'Auth0',
    okta: 'Okta',
  };
  const enabled = (['github', 'google', 'auth0', 'okta'] as const).filter((key) => config[key]);
  const message = loginErrorMessages.get(url.searchParams.get('error') ?? '');
  return {
    title: 'Sign in',
    draw: (h) =>
      h.main.class('login').children(
        h.div.class('print').children(
          wordmark(h),
          h.div
            .class('poster')
            .attr('aria-hidden', 'true')
            .children(Array.from({ length: 21 }, (_, i) => h.i.attr('style', '--i:' + String(i)))),
          h.div.children('Private registry  /  npm + Docker'),
        ),
        h.section.children(
          h.small.children('Workspace access'),
          h.h1.children('Sign in'),
          message && h.p.attr('role', 'alert').children(message),
          enabled.map((provider) =>
            link(
              h,
              '/api/auth/' + provider + '/start',
              'Continue with ' + labels[provider] + '  ↗',
              'provider',
            ),
          ),
          h.p.children(
            enabled.length
              ? 'Need access? Ask your administrator for an invitation.'
              : 'No sign-in provider is configured. Ask your administrator to enable a provider.',
          ),
          enabled.length === 0 &&
            h.div.children(
              link(h, 'https://sandrinodm.github.io/tarlane/login/okta/', 'Set up Okta ↗'),
              ' · ',
              link(h, 'https://sandrinodm.github.io/tarlane/login/auth0/', 'Set up Auth0 ↗'),
            ),
        ),
      ),
  };
});
