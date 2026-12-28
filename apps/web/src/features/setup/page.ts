import type { NpmUpstreamRegistryConfig } from '@/features/registry/model.ts';
import type { H } from '@/ui/document.ts';
import type { Context, Load, Screen } from '@/ui/elements.ts';

import { createRegistryClientConfig } from '@/features/registry/config.ts';
import { getRegistryGuideConfigHandler } from '@/features/registry/operations.server.ts';
import { createDockerRegistryClientConfig } from '@/features/setup/docker/config.ts';
import { getDockerRegistryGuideConfigHandler } from '@/features/setup/docker/operations.server.ts';
import { PLACEHOLDER_REGISTRY_URL } from '@/features/workloads/snippets.ts';
import { code, field, fold, form, link, pick, rows, section, toggle } from '@/ui/elements.ts';
import { Effect } from 'effect';

/**
 * The editor updates command templates without ever requesting a user's password.
 */
export const dockerGuide = Effect.fn('Dashboard.dockerGuide')(function* (): Load<Screen> {
  const config = yield* getDockerRegistryGuideConfigHandler();
  const c = createDockerRegistryClientConfig(
    config.isRegistryUrlConfigured ? config.registryUrl : PLACEHOLDER_REGISTRY_URL,
  );
  return {
    title: 'Connect Docker',
    draw: (h) =>
      h.div
        .class('guide')
        .children(
          h.aside.children(
            h.small.children('Registry host'),
            code(h, c.host),
            link(h, '/docker/tokens', 'Create a Docker token →'),
            !config.isRegistryUrlConfigured &&
              h.p
                .attr('role', 'alert')
                .children('Configure DOCKER_REGISTRY_PUBLIC_URL before using these examples.'),
          ),
          h.article.children(
            section(
              h,
              '01 / Sign in',
              h.p.children('Set TARLANE_DOCKER_PASSWORD to your token in the current shell.'),
              code(h, c.authTokenCommand),
              code(h, c.loginCommand),
            ),
            section(
              h,
              '02 / Tag a local image',
              h.div.attr('id', 'image-editor'),
              code(h, c.tagCommand, true),
            ),
            section(
              h,
              '03 / Push',
              code(h, c.pushImageCommand, true),
              link(h, '/docker/images', 'Browse images →'),
            ),
            section(
              h,
              'Pull and inspect',
              code(h, c.pullCommand, true),
              code(h, c.inspectCommand, true),
            ),
            section(h, 'Sign out', code(h, c.logoutCommand)),
          ),
        ),
  };
});

/**
 * A masked upstream URL round-trips through the credential resolver on the server.
 */
function upstream(h: H, i: string, u?: NpmUpstreamRegistryConfig) {
  const key = i + '.';
  const { enabled, sortOrder, requestTimeoutMs, id, name, url, scopes, onError } = u ?? {
    enabled: true,
    sortOrder: 100,
    requestTimeoutMs: 10_000,
    id: '',
    name: '',
    url: '',
    scopes: [],
    onError: 'stop',
  };
  return fold(
    h,
    u?.name ?? 'Add upstream',
    h.input.attrs({ type: 'hidden', name: 'upstream', value: i }),
    field(h, key + 'id', 'Identifier', { value: id, type: 'text', required: !!u }),
    field(h, key + 'name', 'Name', { value: name, type: 'text', required: !!u }),
    field(h, key + 'url', 'HTTPS URL', { value: url, type: 'url', required: !!u }),
    u?.hasCredentials && h.small.children('Keep ***@ unchanged to preserve stored credentials.'),
    field(h, key + 'scopes', 'Scopes · comma separated', {
      value: scopes.join(', '),
      type: 'text',
      required: false,
    }),
    field(h, key + 'sortOrder', 'Order', { value: String(sortOrder), type: 'number' }),
    field(h, key + 'requestTimeoutMs', 'Timeout in ms', {
      value: String(requestTimeoutMs),
      type: 'number',
    }),
    pick(h, key + 'onError', 'On error', {
      choices: [
        ['stop', 'Stop'],
        ['continue', 'Continue'],
      ],
      value: onError,
    }),
    toggle(h, key + 'enabled', 'Enabled', { checked: enabled }),
    u && toggle(h, key + 'remove', 'Remove this upstream'),
  );
}

/**
 * Only administrators can edit passthrough policy or see masked URL paths.
 */
export const npmGuide = Effect.fn('Dashboard.npmGuide')(function* (ctx: Context): Load<Screen> {
  const config = yield* getRegistryGuideConfigHandler();
  const c = createRegistryClientConfig(
    config.isRegistryUrlConfigured ? config.registryUrl : PLACEHOLDER_REGISTRY_URL,
  );
  const p = config.passthrough;
  return {
    title: 'Connect npm',
    draw: (h) =>
      h.div.class('guide').children(
        h.aside.children(
          h.small.children('Registry URL'),
          code(h, c.registryUrl),
          link(h, '/npm/tokens', 'Create an npm token →'),
          !config.isRegistryUrlConfigured &&
            h.p
              .attr('role', 'alert')
              .children(
                'Examples use a placeholder address. Configure NPM_REGISTRY_PUBLIC_URL before using these examples.',
              ),
        ),
        h.article.children(
          section(
            h,
            '01 / Authenticate',
            code(h, c.authTokenCommand),
            h.p.children(
              'Add one of these configurations to .npmrc. Keep the token in your environment.',
            ),
            code(h, c.scopedNpmrc),
            fold(h, 'Use as default registry', code(h, c.globalNpmrc)),
          ),
          section(
            h,
            '02 / Verify and install',
            code(h, c.verificationCommands),
            code(h, c.installCommand),
          ),
          section(
            h,
            '03 / Publish',
            code(h, c.publishCommand),
            fold(
              h,
              'Trusted publishing',
              code(h, c.trustedPublishCommand),
              link(h, '/workloads', 'Configure workloads →'),
            ),
          ),
          section(
            h,
            'Registry passthrough',
            ctx.user.role === 'admin'
              ? form(h, 'updateNpmPassthroughSettings', 'Save upstreams', {
                  values: {},
                  controls: [
                    toggle(h, 'enabled', 'Enable passthrough', { checked: p.enabled }),
                    field(h, 'minReleaseAgeSeconds', 'Minimum release age in seconds', {
                      value: String(p.minReleaseAgeSeconds),
                      type: 'number',
                    }),
                    ...p.upstreams.map((u, i) => upstream(h, String(i), u)),
                    upstream(h, 'new'),
                  ],
                })
              : rows(h, 'upstreams', ['Registry', 'URL', 'Scopes'], {
                  body: p.upstreams.map((u) => [u.name, u.url, u.scopes.join(', ')]),
                }),
          ),
        ),
      ),
  };
});
