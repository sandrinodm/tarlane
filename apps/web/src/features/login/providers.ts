import type { OidcProviderId } from '@/server/auth/oidc-providers.server.ts';
import type { H } from '@/ui/document.ts';
import type { Load, Screen } from '@/ui/elements.ts';

import { OidcDiscovery } from '@/server/auth/oidc-discovery.server.ts';
import { defaultTokenAuthMethod } from '@/server/auth/oidc-providers.server.ts';
import { oidcRedirectUri } from '@/server/auth/oidc.server.ts';
import { decodeInput } from '@/server/runtime/bridge.server.ts';
import { WebConfig } from '@/server/runtime/config.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { code, link, section, state } from '@/ui/elements.ts';
import { Effect, Option, Schema } from 'effect';

/**
 * Only the deployment can select the issuer. No credentials or raw provider responses enter the
 * view.
 */
const providerSetup = Effect.fn('auth.providerSetup')(function* (url: URL) {
  yield* (yield* CurrentUser).admin;
  const id = yield* decodeInput(Schema.Literals(['okta', 'auth0']))(
    url.searchParams.get('tab') ?? 'okta',
  );
  const settings = yield* WebConfig;
  const provider = Option.getOrNull(settings[id]);
  const requested = yield* decodeInput(Schema.Literals(['0', '1']))(
    url.searchParams.get('check') ?? '0',
  );
  const check =
    requested === '1' && provider
      ? yield* Effect.match((yield* OidcDiscovery).discover(provider, { rememberFailure: true }), {
          onFailure: () => 'failed' as const,
          onSuccess: (metadata) =>
            metadata.authorization_endpoint && metadata.token_endpoint && metadata.jwks_uri
              ? ('success' as const)
              : ('incomplete' as const),
        })
      : null;
  return {
    id,
    callback: oidcRedirectUri({ id }, settings.appPublicUrl),
    issuer: provider?.issuer,
    method: provider?.tokenAuthMethod ?? defaultTokenAuthMethod(id),
    connections: provider?.allowedConnections ?? [],
    check,
  };
});

/**
 * Example `login.json` for `tarlane configure`. Templates deliberately use placeholders even when
 * the provider is already active.
 */
function template(id: OidcProviderId, method: string, connections: ReadonlyArray<string>) {
  const allowed = connections.length > 0 ? connections : ['auth0'];
  return id === 'okta'
    ? [
        '{',
        '  "oktaIssuer": "https://example.okta.com",',
        '  "oktaClientId": "<client id>",',
        '  "oktaTokenAuthMethod": "' + method + '"',
        '}',
      ].join('\n')
    : [
        '{',
        '  "auth0Issuer": "https://example.us.auth0.com/",',
        '  "auth0ClientId": "<client id>",',
        '  "auth0TokenAuthMethod": "' + method + '",',
        '  "auth0AllowedConnections": [' + allowed.map((name) => '"' + name + '"').join(', ') + ']',
        '}',
      ].join('\n');
}

/**
 * Explain what discovery can verify before the operator tries a real sign-in.
 */
function discovery(h: H, id: OidcProviderId, check: 'success' | 'failed' | 'incomplete' | null) {
  return h.div
    .class('discovery')
    .children(
      h.form.children(
        h.input.attrs({ type: 'hidden', name: 'tab', value: id }),
        h.input.attrs({ type: 'hidden', name: 'check', value: '1' }),
        h.button.class('primary').attrs({ type: 'submit' }).children('Check discovery'),
      ),
      check === 'success' &&
        h.p
          .attr('role', 'status')
          .children('Discovery passed. Test sign-in to verify the credentials and callback.'),
      check === 'failed' &&
        h.p
          .attr('role', 'alert')
          .children(
            'Discovery failed. Check the issuer, HTTPS endpoints, S256 support and token authentication method.',
          ),
      check === 'incomplete' &&
        h.p
          .attr('role', 'alert')
          .children(
            'Incomplete metadata. The provider must publish authorization, token and signing key endpoints.',
          ),
      h.p.class('muted').children('Sign-in metadata can be cached for one hour.'),
    );
}

/**
 * Switch providers without repeating a discovery request.
 */
function providerTabs(h: H, okta: boolean) {
  return h.nav
    .class('tabs')
    .attr('aria-label', 'Identity provider')
    .children(
      h.a.attrs({ href: '?tab=okta', 'aria-current': okta ? 'page' : 'false' }).children('Okta'),
      h.a.attrs({ href: '?tab=auth0', 'aria-current': okta ? 'false' : 'page' }).children('Auth0'),
    );
}

/**
 * Read-only deployment guidance for the selected dashboard identity provider.
 */
export const loginProviders = Effect.fn('Dashboard.loginProviders')(function* (
  url: URL,
): Load<Screen> {
  const { id, callback, issuer, method, connections, check } = yield* providerSetup(url);
  const okta = id === 'okta';
  const label = okta ? 'Okta' : 'Auth0';
  return {
    title: 'Login providers',
    draw: (h) =>
      h.div.children(
        providerTabs(h, okta),
        h.div
          .class('guide provider-guide')
          .children(
            h.aside.children(
              h.small.children('Current deployment'),
              state(h, issuer ? 'enabled' : 'disabled'),
              issuer
                ? h.div.children(
                    h.small.children('Issuer'),
                    code(h, issuer),
                    h.small.children('Token authentication'),
                    h.code.children(method),
                    !okta &&
                      h.div.children(
                        h.small.children('Allowed strategies'),
                        h.code.children(connections.join(', ') || 'All enabled connections'),
                      ),
                    !okta &&
                      connections.length === 0 &&
                      h.p
                        .class('notice')
                        .children('Restrict auth0AllowedConnections before inviting users.'),
                    discovery(h, id, check),
                  )
                : h.p.children(
                    'Set the issuer, client ID and client secret, then run tarlane configure to enable ',
                    label,
                    '.',
                  ),
              link(
                h,
                'https://sandrinodm.github.io/tarlane/login/' + id + '/',
                label + ' setup guide ↗',
              ),
            ),
            h.article.children(
              section(
                h,
                '01 / Register the application',
                h.p.children(
                  okta
                    ? 'In Okta, create an OIDC Web Application with Authorization Code. Assign the people or groups who need access.'
                    : 'In Auth0, create a Regular Web Application. Enable Authorization Code, RS256 and the connections your team uses.',
                ),
                h.strong.children(okta ? 'Sign-in redirect URI' : 'Allowed Callback URLs'),
                code(h, callback),
              ),
              section(
                h,
                '02 / Configure the dashboard Worker',
                h.p.children(
                  'Save these example settings as login.json. The Tarlane CLI asks for the client secret, so keep it out of the file.',
                ),
                code(h, template(id, method, connections)),
                h.p.children(
                  okta
                    ? 'Use the organization issuer or the full custom authorization server issuer, including /oauth2/default when applicable.'
                    : 'Use your tenant or custom login domain. Match each allowed strategy to the text before | in the Auth0 user ID. Use auth0 for database accounts.',
                ),
                h.p.children(
                  'Match the client authentication method in both places. Use client_secret_basic for Basic or client_secret_post for Post.',
                ),
                code(
                  h,
                  'npx @tarlane/cli@<installed version> configure --stage prod --config login.json',
                ),
              ),
              section(
                h,
                '03 / Test sign-in',
                h.p.children(
                  'Keep your current session open. In a private window, open the login page and choose Continue with ',
                  label,
                  '. Use a verified email already listed in Users.',
                ),
                code(h, new URL('/login', callback).href),
                link(h, '/users', 'Review dashboard users →'),
              ),
            ),
          ),
      ),
  };
});
