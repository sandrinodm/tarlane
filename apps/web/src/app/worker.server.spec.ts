import { createOrganizationHandler } from '@/features/organizations/operations.server.ts';
import { readme } from '@/features/packages/readme.ts';
import {
  createWorkloadHandler,
  updateWorkloadHandler,
} from '@/features/workloads/operations.server.ts';
import {
  PLACEHOLDER_REGISTRY_URL,
  TARLANE_NPM_AUTH_SCRIPT,
} from '@/features/workloads/snippets.ts';
import { runDashboard } from '@/server/runtime/bridge.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { deleteCookie, dispatch, getCookie, setCookie } from '@/server/runtime/http.server.ts';
import { makeTestRuntime, makeTestRuntimeWithLayer, testAdmin, testLayer } from '@/test/runtime.ts';
import {
  createRegistryManagementFixture,
  seedPackageVersion,
  seedRegistryPackage,
  seedRegistryUser,
} from '@/test/test-utils.ts';
import { renderPage } from '@/ui/document.ts';
import { runSql } from '@tarlane/db/test/client';
import { Effect, Layer } from 'effect';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';

import worker from './worker.server.ts';

const runtime = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('@/server/runtime/layer.server.ts', () => ({ webRuntime: () => runtime.current }));

const origin = 'https://registry.example.test';
const db = createRegistryManagementFixture();
const member = {
  id: 'member',
  email: 'member@example.test',
  displayName: 'Member',
  role: 'member' as const,
};
const adminRuntime = makeTestRuntime({ db: db.db, user: testAdmin });
const memberRuntime = makeTestRuntime({ db: db.db, user: member });
const anonymous = makeTestRuntime({ db: db.db, user: null });
let workloadId = '';

/**
 * Exercise the Worker with disposable local data and no provider calls.
 */
function visit(route: string) {
  return worker.fetch(new Request(origin + route));
}

/**
 * Submit a browser form to the Worker. Without extra headers it is an ordinary form submission.
 */
function post(
  route: string,
  fields: Record<string, string>,
  from = origin,
  headers: Record<string, string> = {},
) {
  const body = new URLSearchParams(fields);
  return worker.fetch(
    new Request(origin + route, {
      method: 'POST',
      headers: { ...headers, Origin: from, 'Content-Length': String(body.toString().length) },
      body,
    }),
  );
}

/**
 * Read one attribute of a rendered tag. An attribute without a value reads as empty.
 */
function attribute(tag: string, name: string) {
  const match = new RegExp(`\\s${name}(?:="([^"]*)")?(?=[\\s/>])`, 'u').exec(tag);
  return match ? (match[1] ?? '').replaceAll('&quot;', '"').replaceAll('&amp;', '&') : undefined;
}

/**
 * Collect the fields a browser submits for the first form of an action, before any input.
 */
function renderedFields(html: string, action: string) {
  const form = html
    .match(/<form[^>]*>.*?<\/form>/gsu)
    ?.find((candidate) => candidate.includes(`data-action="${action}"`));
  if (form === undefined) {
    throw new Error('No form for ' + action);
  }

  const fields: Record<string, string> = {};
  for (const tag of form.match(/<input[^>]*>/gu) ?? []) {
    const name = attribute(tag, 'name');
    const choice = ['checkbox', 'radio'].includes(attribute(tag, 'type') ?? '');
    if (name && (!choice || attribute(tag, 'checked') !== undefined)) {
      fields[name] = attribute(tag, 'value') ?? '';
    }
  }

  return fields;
}

beforeAll(async () => {
  runtime.current = adminRuntime;
  await seedRegistryUser(db.db, testAdmin);
  await seedRegistryUser(db.db, member);
  await runDashboard(
    createOrganizationHandler({ slug: 'acme', displayName: 'Acme', description: '' }),
  );
  await seedRegistryPackage(db.db);
  await seedPackageVersion(db.db, '1.2.0');
  await runSql(
    db.db`INSERT INTO "docker_repositories" ${db.db.insert({
      name: 'team/api',
      normalizedName: 'team/api',
      namespace: 'team',
      visibility: 'private',
      createdAt: 100,
      updatedAt: 100,
    })}`,
  );
  const result = await runDashboard(
    createWorkloadHandler({
      name: 'Preview',
      provider: 'vercel',
      claims: { owner_id: 'team_abc123', project_id: 'prj_def456', environments: ['production'] },
    }),
  );
  workloadId = result.id;
});

afterAll(async () => {
  await Promise.all([adminRuntime.dispose(), memberRuntime.dispose(), anonymous.dispose()]);
  db.close();
});

describe('Effect UI dashboard documents', () => {
  it.each([
    ['/', 'Overview'],
    ['/login', 'Sign in'],
    ['/npm/packages', '@acme/widget'],
    ['/npm/packages/%40acme%2Fwidget', '@acme/widget'],
    ['/npm/packages/%40acme%2Fwidget?tab=versions', '1.2.0'],
    ['/npm/packages/%40acme%2Fwidget?tab=files', 'Browse'],
    [
      '/npm/packages/%40acme%2Fwidget?tab=files&version=0.1.0&file=index.js',
      'Version 0.1.0 is unavailable.',
    ],
    ['/npm/packages/%40acme%2Fwidget?tab=stale', 'npm install'],
    ['/docker/images/team%2Fapi?tab=manifests', 'No manifests have been pushed.'],
    ['/docker/images/team%2Fapi?tab=pushes', 'No push attempts recorded.'],
    ['/npm/packages/%40acme%2Fwidget?tab=tags', 'tags'],
    ['/npm/packages/%40acme%2Fwidget?tab=access', 'Workloads'],
    ['/npm/organizations', 'Acme'],
    ['/npm/organizations/acme', '@acme'],
    ['/npm/tokens', 'New npm token'],
    ['/npm/releases', 'Stale uploads'],
    ['/npm/registry', 'Connect npm'],
    ['/docker/registry', 'Connect Docker'],
    ['/docker/images', 'team/api'],
    ['/docker/images/team%2Fapi', 'team/api'],
    ['/docker/images/team%2Fapi?tab=access', 'Repository access'],
    ['/docker/tokens', 'New Docker token'],
    ['/docker/audit', 'Docker activity'],
    ['/docker/operations', 'Operations'],
    ['/audit-logs', 'Activity'],
    ['/users', 'Invite a user'],
    ['/users/member', 'member@example.test'],
    ['/users/member?tab=access', 'Docker'],
    ['/users/member?tab=sessions', 'sessions'],
    ['/users/member?tab=tokens', 'New npm token'],
    ['/workloads', 'Preview'],
    ['/workloads/:id', 'Preview'],
    ['/workloads/:id?tab=setup', 'Install'],
    ['/workloads/:id?tab=access', 'Find a grant target'],
    ['/workloads/:id?tab=sessions', 'Revoke sessions'],
  ])('renders %s with no client state bootstrap', async (route, text) => {
    runtime.current = adminRuntime;
    const response = await visit(route.replace(':id', workloadId));
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain(text);
    expect(html).not.toContain('<select');
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    expect(response.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    expect(html).not.toMatch(/<script[^>]+type="application\/json"/u);
  });

  it('offers setup help before the first provider is enabled', async () => {
    runtime.current = anonymous;
    const page = await (await visit('/login')).text();
    expect(page).toContain('Set up Okta');
    expect(page).toContain('Set up Auth0');
    expect(page).not.toContain('Continue with Okta');
    expect((await visit('/login-providers')).headers.get('Location')).toBe('/login');
    runtime.current = memberRuntime;
    expect((await visit('/login-providers?tab=auth0&check=1')).status).toBe(404);
    expect(await (await visit('/users')).text()).not.toContain('/login-providers');
    runtime.current = adminRuntime;
    const setup = await (await visit('/login-providers')).text();
    expect(setup).toContain('oktaClientId');
    expect(setup).toContain('configure --stage prod --config login.json');
    expect(setup).not.toContain('>Check discovery</button>');
  });

  it.each([
    ['okta', 'https://acme.okta.com/oauth2/default', 'client_secret_basic'],
    ['auth0', 'https://acme.us.auth0.com/', 'client_secret_post'],
  ])(
    'matches the %s setup callback with the actual sign-in redirect',
    async (id, issuer, method) => {
      const requests: Array<string> = [];
      const base = new URL(issuer).origin;
      const app = makeTestRuntime({
        db: db.db,
        env: {
          APP_PUBLIC_URL: 'https://dashboard.example.com',
          OKTA_ISSUER: 'acme.okta.com/oauth2/default/',
          OKTA_CLIENT_ID: 'okta-test-client',
          OKTA_CLIENT_SECRET: 'example-okta-secret',
          AUTH0_ISSUER: 'acme.us.auth0.com',
          AUTH0_CLIENT_ID: 'auth0-test-client',
          AUTH0_CLIENT_SECRET: 'example-auth0-secret',
          AUTH0_ALLOWED_CONNECTIONS: 'auth0,samlp',
        },
        issuerFetch: (input) => {
          requests.push(input instanceof Request ? input.url : input.toString());
          return Promise.resolve(
            Response.json({
              issuer,
              authorization_endpoint: base + '/authorize',
              token_endpoint: base + '/token',
              jwks_uri: base + '/keys',
              code_challenge_methods_supported: ['S256'],
              token_endpoint_auth_methods_supported: [method],
            }),
          );
        },
      });
      try {
        runtime.current = app;
        const loginPage = await (await visit('/login')).text();
        expect(loginPage).toContain('Continue with Okta');
        expect(loginPage).toContain('Continue with Auth0');
        expect(loginPage).not.toContain(issuer);
        const route = '/login-providers?tab=' + id;
        const page = await (await visit(route)).text();
        const callback = 'https://dashboard.example.com/api/auth/' + id + '/callback';
        expect(page).toContain(callback);
        expect(page).toContain(method);
        expect(page).toContain(issuer);
        expect(page).not.toMatch(/example-(okta|auth0)-secret|test-client/u);
        expect(page.includes('auth0, samlp')).toBe(id === 'auth0');

        expect(requests).toEqual([]);
        const checked = await visit(route + '&check=1&issuer=https://ignored.example.com');
        expect(checked.headers.get('Cache-Control')).toContain('no-store');
        expect(await checked.text()).toContain('Discovery passed');
        expect(requests).toEqual([
          issuer.replace(/\/$/u, '') + '/.well-known/openid-configuration',
        ]);
        const start = await visit('/api/auth/' + id + '/start');
        expect(start.status).toBe(302);
        const target = new URL(start.headers.get('Location') ?? '');
        expect(target.origin).toBe(base);
        expect(target.searchParams.get('redirect_uri')).toBe(callback);
        expect(target.searchParams.get('code_challenge_method')).toBe('S256');
        expect(target.searchParams.get('scope')).toBe('openid email profile');
        expect(target.searchParams.get('nonce')).toBeTruthy();
        expect(target.searchParams.get('state')).toBeTruthy();
      } finally {
        await app.dispose();
      }
    },
  );

  it('distinguishes incomplete metadata from a verified setup and flags unrestricted connections', async () => {
    const app = makeTestRuntime({
      db: db.db,
      env: {
        AUTH0_ISSUER: 'acme.us.auth0.com',
        AUTH0_CLIENT_ID: 'client',
        AUTH0_CLIENT_SECRET: 'dummy',
        AUTH0_TOKEN_AUTH_METHOD: 'client_secret_basic',
      },
      issuerFetch: () => Promise.resolve(Response.json({ issuer: 'https://acme.us.auth0.com/' })),
    });
    try {
      runtime.current = app;
      const html = await (await visit('/login-providers?tab=auth0&check=1')).text();
      expect(html).toContain('Incomplete metadata');
      expect(html).toContain('Restrict auth0AllowedConnections');
      expect(html).toContain('"auth0TokenAuthMethod": "client_secret_basic"');
      expect(html).not.toContain('Discovery passed');
    } finally {
      await app.dispose();
    }
  });

  it('reports a discovery mismatch without exposing the response', async () => {
    const app = makeTestRuntime({
      db: db.db,
      env: {
        AUTH0_ISSUER: 'acme.us.auth0.com',
        AUTH0_CLIENT_ID: 'client',
        AUTH0_CLIENT_SECRET: 'dummy',
      },
      issuerFetch: () =>
        Promise.resolve(Response.json({ issuer: 'https://unexpected.example.com/' })),
    });
    try {
      runtime.current = app;
      const html = await (await visit('/login-providers?tab=auth0&check=1')).text();
      expect(html).toContain('Discovery failed');
      expect(html).not.toContain('unexpected.example.com');
    } finally {
      await app.dispose();
    }
  });

  it('defaults invitations to a member when JavaScript is unavailable', async () => {
    runtime.current = adminRuntime;
    const html = await (await visit('/users')).text();
    const group = html.match(/<fieldset[^>]*data-picker[^>]*>(.*?)<\/fieldset>/su)?.[1];
    expect(group).toContain('<legend>Role</legend>');
    expect(group).toMatch(
      /<input(?=[^>]*type="radio")(?=[^>]*name="role")(?=[^>]*value="member")[^>]*checked/u,
    );
    expect(group).not.toMatch(/<input(?=[^>]*value="admin")[^>]*checked/u);
  });

  it.each([
    ['/npm/packages/%40acme%2Fwidget?tab=access', 'createPublishGrant', 'packageName'],
    ['/docker/images/team%2Fapi?tab=access', 'createDockerRepositoryGrant', 'repositoryName'],
  ])('leaves the recipient of a grant on %s unselected', async (route, action, target) => {
    runtime.current = adminRuntime;
    const html = await (await visit(route)).text();
    expect(html).toContain('data-placeholder="Select member"');
    expect(html).toMatch(/<input(?=[^>]*name="userId")(?=[^>]*value="member")[^>]*required/u);
    const fields = renderedFields(html, action);
    expect(fields).toMatchObject({ action, role: 'maintainer' });
    expect(fields[target]).toBeTruthy();
    expect(fields).not.toHaveProperty('userId');
    expect((await post(route, fields)).status).toBe(400);
  });

  it('keeps the npm setup page and its passthrough editor without a registry URL', async () => {
    const app = makeTestRuntime({ db: db.db, env: { NPM_REGISTRY_PUBLIC_URL: ' ' } });
    try {
      runtime.current = app;
      const response = await visit('/npm/registry');
      const html = await response.text();
      expect(response.status).toBe(200);
      expect(html).toContain('Configure NPM_REGISTRY_PUBLIC_URL');
      expect(html).toContain('npm publish  --registry=https://registry.example.com');
      expect(html).toContain('data-action="updateNpmPassthroughSettings"');
    } finally {
      await app.dispose();
    }

    runtime.current = adminRuntime;
    expect(await (await visit('/npm/registry')).text()).not.toContain('Configure NPM_REGISTRY');
  });

  it('shows image details without a registry host and keeps exact sizes for sorting', async () => {
    const repositoryName = 'team/sized';
    const digest = 'sha256:' + 'a'.repeat(64);
    await runSql(
      db.db`INSERT INTO "docker_repositories" ${db.db.insert({
        name: repositoryName,
        normalizedName: repositoryName,
        namespace: 'team',
        visibility: 'private',
        createdAt: 100,
        updatedAt: 100,
      })}`,
    );
    await runSql(
      db.db`INSERT INTO "docker_manifests" ${db.db.insert({
        repositoryName,
        digest,
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        size: 2_097_152,
        manifestJson: '{}',
        r2Key: 'docker/manifests/team/sized',
        createdAt: 100,
      })}`,
    );
    const route = '/docker/images/team%2Fsized?tab=';
    runtime.current = adminRuntime;
    const configured = await (await visit(route + 'manifests')).text();
    expect(configured).toContain('docker pull docker.example.com/team/sized@' + digest);
    expect(configured).toMatch(/<data value="2097152">2 MiB<\/data>/u);

    const app = makeTestRuntime({
      db: db.db,
      env: { NPM_REGISTRY_PUBLIC_URL: '', DOCKER_REGISTRY_PUBLIC_URL: '' },
    });
    try {
      runtime.current = app;
      await Promise.all(
        ['tags', 'manifests', 'pushes', 'access'].map(async (tab) => {
          const response = await visit(route + tab);
          expect(response.status).toBe(200);
          expect(await response.text()).toContain('Make public');
        }),
      );

      const html = await (await visit(route + 'manifests')).text();
      expect(html).toContain('Configure DOCKER_REGISTRY_PUBLIC_URL');
      expect(html).not.toContain('docker pull');
    } finally {
      await app.dispose();
    }
  });

  it('opens another image tab at its newest entries', async () => {
    runtime.current = adminRuntime;
    const html = await (
      await visit('/docker/images/team%2Fapi?tab=tags&before=v1&time=100')
    ).text();
    expect(html).toContain('← Newest');
    const tabs = html.match(/<nav[^>]*class="tabs"[^>]*>.*?<\/nav>/su)?.[0] ?? '';
    expect(tabs).toContain('href="/docker/images/team%2Fapi?tab=manifests"');
    expect(tabs).not.toMatch(/before=|time=/u);
  });

  it('links a profile to the pages for publishing tokens and organization grants', async () => {
    runtime.current = memberRuntime;
    const own = await (await visit('/users/member?tab=tokens')).text();
    expect(own).toMatch(/<a[^>]*href="\/npm\/tokens"[^>]*>Create a publishing token →/u);
    expect(renderedFields(own, 'createUserToken').readonly).toBe('true');
    expect(await (await visit('/users/member?tab=access')).text()).not.toContain(
      'Choose an organization',
    );
    runtime.current = adminRuntime;
    expect(await (await visit('/users/member?tab=tokens')).text()).not.toContain(
      'Create a publishing token',
    );
    expect(await (await visit('/users/member?tab=access')).text()).toMatch(
      /<a[^>]*href="\/npm\/organizations"[^>]*>Choose an organization →/u,
    );
  });

  it('redirects anonymous requests and rejects cross-site writes', async () => {
    runtime.current = anonymous;
    expect((await visit('/users')).headers.get('Location')).toBe('/login');
    expect((await post('/users', { action: 'deleteUser' }, 'https://other.example')).status).toBe(
      403,
    );
  });

  it('redacts private controls for members and rejects forged administrator commands', async () => {
    runtime.current = memberRuntime;
    expect(await (await visit('/users')).text()).not.toContain('Invite a user');
    expect(
      (
        await post('/users', {
          action: 'createUser',
          email: 'a@example.org',
          displayName: 'A',
          role: 'admin',
        })
      ).status,
    ).toBeGreaterThanOrEqual(400);
  });

  it('rejects unknown paths, inherited command names and unconfirmed writes', async () => {
    runtime.current = adminRuntime;
    expect((await visit('/unknown')).status).toBe(404);
    expect((await visit('/npm/packages/%GG')).status).toBe(404);
    expect((await post('/users', { action: 'constructor' })).status).toBe(400);
    expect((await post('/users/member', { action: 'deleteUser', userId: 'member' })).status).toBe(
      400,
    );
  });

  it('limits actions to their own pages and confirms permanent deletes by package name', async () => {
    runtime.current = adminRuntime;
    expect(
      (
        await post('/unknown', {
          action: 'createOrganization',
          slug: 'invalid',
          displayName: 'Invalid',
        })
      ).status,
    ).toBe(400);
    const response = await post('/npm/packages/%40acme%2Fwidget', {
      action: 'purgePackage',
      confirm: 'purgePackage',
      resource: '@acme/other',
      packageName: '@acme/widget',
      reason: 'maintenance',
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('exact package name');
  });

  it('handles a form of unknown length and caps its actual bytes', async () => {
    runtime.current = adminRuntime;
    const target = origin + '/npm/organizations';
    const headers = { Origin: origin, 'X-Dashboard-Form': '1' };
    const body = new URLSearchParams({
      action: 'createOrganization',
      slug: 'tools',
      displayName: 'Tools',
      description: '',
    });
    const result = await worker.fetch(new Request(target, { method: 'POST', headers, body }));
    expect(result.status).toBe(204);
    expect(result.headers.get('X-Dashboard-Location')).toBe('/npm/organizations');
    const huge = new URLSearchParams({ action: 'createOrganization', slug: 'a'.repeat(131_073) });
    const rejected = await worker.fetch(
      new Request(target, { method: 'POST', headers, body: huge }),
    );
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).toContain('too large');
  });

  it('creates an image pull token and revokes it through the same page', async () => {
    runtime.current = adminRuntime;
    const route = '/docker/tokens';
    const issue = await post(route, {
      action: 'createDockerCredential',
      name: 'QA pull',
      actions: 'pull',
      repositoryTarget: 'team/api',
      expiresInDays: '7',
      description: '',
    });
    expect(issue.status).toBe(200);
    const list = await (await visit(route)).text();
    const credentialId = list.match(/name="credentialId" value="([^"]+)"/u)?.[1] ?? '';
    expect(credentialId).toBeTruthy();
    const revoke = await post(route, {
      action: 'revokeDockerCredential',
      credentialId,
      confirm: 'revokeDockerCredential',
    });
    expect(revoke.status).toBe(303);
    expect(await (await visit(route)).text()).toContain('revoked');
  });

  it('issues only one credential for concurrent submissions of one form', async () => {
    runtime.current = adminRuntime;
    const route = '/npm/tokens';
    const page = await (await visit(route)).text();
    const issuanceId = page.match(/name="issuanceId" value="([^"]+)"/u)?.[1] ?? '';
    expect(issuanceId).toBeTruthy();
    const fields = {
      action: 'createToken',
      issuanceId,
      name: 'Retry test',
      permissions: 'read',
      scopeType: 'all',
      expiresInDays: '7',
    };
    const responses = await Promise.all([post(route, fields), post(route, fields)]);
    expect(
      responses.map((response) => response.status).toSorted((left, right) => left - right),
    ).toEqual([200, 400]);
    const replay = await post(route, fields);
    expect(await replay.text()).toContain('already issued');
    expect((await (await visit(route)).text()).match(/Retry test/gu)).toHaveLength(1);
  });

  it('creates a scoped token and never renders its secret again in the list', async () => {
    runtime.current = adminRuntime;
    const response = await post('/npm/tokens', {
      action: 'createToken',
      name: 'Local install',
      permissions: 'read',
      scopeType: 'package',
      scopeTarget: '@acme/widget',
      expiresInDays: '7',
      description: '',
    });
    const body = await response.text();
    expect(response.status).toBe(200);
    const secret = body.match(/<code[^>]*>([^<]+)<\/code>/u)?.[1];
    expect(secret).toBeTruthy();
    const list = await (await visit('/npm/tokens')).text();
    expect(list).toContain('Local install');
    expect(list).not.toContain(secret);
  });

  it('renders Markdown, escapes HTML and avoids automatic requests to publishers', async () => {
    const html = await runDashboard(
      renderPage((h) =>
        readme(
          h,
          '# Instructions\n\n[Guide](https://docs.example.com/)\n\n![Build](https://img.example.com/build.svg)\n\n<script>alert(1)</script>\n\n[bad](javascript:alert)',
        ),
      ),
    );
    expect(html).toContain('<h3>Instructions</h3>');
    expect(html).toContain('href="https://docs.example.com/"');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain('<img');
  });

  it('keeps cookie contexts isolated and expresses lifetimes in seconds', async () => {
    const answers = await Promise.all(
      ['alpha', 'beta'].map((value) =>
        dispatch(new Request(origin, { headers: { cookie: 'owner=' + value } }), async () => {
          await Promise.resolve();
          setCookie('first', getCookie('owner') ?? '', {
            maxAge: 60,
            secure: true,
            path: '/',
            httpOnly: true,
          });
          deleteCookie('second', { path: '/' });
          return new Response(null);
        }),
      ),
    );
    for (const [index, response] of answers.entries()) {
      const cookies = response.headers.getSetCookie();
      expect(cookies[0]).toContain(index === 0 ? 'first=alpha' : 'first=beta');
      expect(cookies[0]).toContain('Max-Age=60');
      expect(cookies[1]).toContain('Max-Age=0');
    }
  });

  it('limits workload creation to administrators and exposes the selected provider fields', async () => {
    runtime.current = memberRuntime;
    expect(await (await visit('/workloads?provider=github')).text()).not.toContain(
      'Create workload',
    );
    runtime.current = adminRuntime;
    const github = await (await visit('/workloads?provider=github')).text();
    expect(github).toContain('name="workflowFilename"');
    expect(github).not.toContain('name="vercelTeamId"');
    expect(await (await visit('/workloads?provider=gitlab')).text()).toContain('name="ciFilePath"');
    const circle = await (await visit('/workloads?provider=circleci')).text();
    expect(circle).toMatch(/<input[^>]*name="circlePipelineDefinitionId"[^>]*required/u);
    expect(circle).toMatch(/<input[^>]*name="circleVcsOrigin"[^>]*required/u);
  });

  it('serves the reviewed helper as an authenticated download', async () => {
    const route = '/workloads/helper/tarlane-npm-auth.mjs';
    runtime.current = anonymous;
    expect((await visit(route)).headers.get('Location')).toBe('/login');
    runtime.current = memberRuntime;
    const response = await visit(route);
    expect(response.headers.get('Content-Disposition')).toContain(
      'attachment; filename="tarlane-npm-auth.mjs"',
    );
    expect(await response.text()).toBe(TARLANE_NPM_AUTH_SCRIPT);
  });

  it('keeps Vercel grants read-only across both grant entry points', async () => {
    runtime.current = adminRuntime;
    const route = '/workloads/' + workloadId;
    const access = await (await visit(route + '?tab=access')).text();
    expect(access).toContain('name="permission" value="read"');
    expect(access).not.toContain('name="allowPublish"');
    const resource = await (await visit('/npm/packages/%40acme%2Fwidget?tab=access')).text();
    expect(resource).toContain('Grant Vercel access');
    expect(resource).not.toContain('name="allowStage"');
    const fields = { action: 'createWorkloadGrant', workloadId, packageName: '@acme/widget' };
    const rejected = await post(route, { ...fields, permission: 'publish', allowPublish: 'true' });
    expect(await rejected.text()).toContain('can only receive read access');
    expect((await post(route, { ...fields, permission: 'read' })).status).toBe(303);
    const setup = await (await visit(route + '?tab=setup')).text();
    expect(setup).toContain('@acme:registry=');
    expect(setup).toContain('pnpm install --frozen-lockfile');
    expect(setup).not.toContain('Publish packages');
    const saved = await (await visit(route + '?tab=access')).text();
    expect(saved).toContain('Remove grant');
    expect(saved).not.toContain('Save permissions');
  });

  it('refuses a workload form rendered before another administrator restricted it', async () => {
    runtime.current = adminRuntime;
    const context = 'eeeeeeee-1111-4222-8333-444444444444';
    const claims = {
      'oidc.circleci.com/org-id': 'aaaaaaaa-1111-4222-8333-444444444444',
      'oidc.circleci.com/project-id': 'bbbbbbbb-1111-4222-8333-444444444444',
      'oidc.circleci.com/pipeline-definition-id': 'cccccccc-1111-4222-8333-444444444444',
      'oidc.circleci.com/vcs-origin': 'github.com/acme/widget',
    };
    const { id } = await runDashboard(
      createWorkloadHandler({ name: 'Stale form', provider: 'circleci', claims }),
    );
    const route = '/workloads/' + id;
    const stale = renderedFields(await (await visit(route)).text(), 'updateWorkload');
    await runDashboard(
      updateWorkloadHandler({
        workloadId: id,
        claims: { ...claims, 'oidc.circleci.com/context-ids': [context] },
      }),
    );

    const refused = await post(route, { ...stale, description: 'Nightly' });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(await refused.text()).toContain('changed by someone else');

    const page = await (await visit(route)).text();
    expect(page).toContain(context);
    const fresh = renderedFields(page, 'updateWorkload');
    expect((await post(route, { ...fresh, description: 'Nightly' })).status).toBe(303);
    const saved = await (await visit(route)).text();
    expect(saved).toContain('Nightly');
    expect(saved).toContain(context);
  });

  it('yanks and purges a whole package with the fields its forms render', async () => {
    runtime.current = adminRuntime;
    const packageName = '@acme/retired';
    const route = '/npm/packages/' + encodeURIComponent(packageName);
    await seedRegistryPackage(db.db, { packageName });
    await seedPackageVersion(db.db, '1.0.0', { packageName });
    await seedPackageVersion(db.db, '2.0.0', { packageName });
    const page = await (await visit(route)).text();
    const yank = renderedFields(page, 'yankPackageVersion');
    const yanked = await post(route, { ...yank, reason: 'old', confirm: 'yankPackageVersion' });
    expect(yanked.status).toBe(303);
    expect(
      db.sqliteDb
        .prepare('SELECT DISTINCT status FROM npm_package_versions WHERE package_name = ?')
        .all(packageName)
        .map((row) => row.status),
    ).toEqual(['yanked']);

    const purge = renderedFields(page, 'purgePackage');
    const purged = await post(route, {
      ...purge,
      reason: 'old',
      resource: packageName,
      confirm: 'purgePackage',
    });
    expect(purged.status).toBe(303);
    expect(purged.headers.get('Location')).toBe('/npm/packages');
    expect((await visit(route)).status).toBe(404);
  });

  it.each([
    ['plain', {}],
    ['enhanced', { 'X-Dashboard-Form': '1' }],
  ])('lists files a purge could not delete, not a redirect (%s form)', async (kind, headers) => {
    const packageName = '@acme/leftover-' + kind;
    const route = '/npm/packages/' + encodeURIComponent(packageName);
    await seedRegistryPackage(db.db, { packageName });
    await seedPackageVersion(db.db, '1.0.0', { packageName });
    db.sqliteDb
      .prepare('UPDATE npm_package_versions SET readme_r2_key = ? WHERE package_name = ?')
      .run('packages/leftover/readme.md', packageName);
    const failing = makeTestRuntime({
      db: db.db,
      user: testAdmin,
      bucket: { delete: () => Promise.reject(new Error('R2 unavailable')) },
    });
    runtime.current = failing;
    const fields = {
      packageName,
      version: '',
      reason: 'old',
      resource: packageName,
      confirm: 'purgePackage',
      action: 'purgePackage',
    };
    const purged = await post(route, fields, origin, headers);
    await failing.dispose();

    expect(purged.headers.get('Location')).toBeNull();
    expect(purged.headers.get('X-Dashboard-Location')).toBeNull();
    expect(purged.status).toBe(200);
    // The form script shows the text of the alert, so the files have to be inside it.
    expect(await purged.text()).toMatch(/role="alert"[^<]*packages\/leftover\/readme\.md/u);
  });

  it.each([
    ['page', () => visit('/npm/tokens'), 200],
    [
      'form',
      () =>
        post('/npm/organizations', {
          action: 'createOrganization',
          slug: 'counted',
          displayName: 'Counted',
          description: '',
        }),
      303,
    ],
  ] as const)('resolves the signed-in user once per %s', async (_kind, send, status) => {
    let reads = 0;
    const fixed = CurrentUser.resolved(testAdmin);
    const counted = Effect.tap(fixed.required, () =>
      Effect.sync(() => {
        reads += 1;
      }),
    );
    const counting = makeTestRuntimeWithLayer(
      Layer.merge(
        testLayer({ db: db.db }),
        Layer.succeed(
          CurrentUser,
          CurrentUser.of({ option: Effect.orDie(counted), required: counted, admin: counted }),
        ),
      ),
    );
    runtime.current = counting;
    const response = await send();
    await counting.dispose();

    expect(response.status).toBe(status);
    expect(reads).toBe(1);
  });

  it('shows a placeholder host in the Docker guide until its URL is configured', async () => {
    runtime.current = adminRuntime;
    const page = await (await visit('/docker/registry')).text();
    expect(page).toContain('Configure DOCKER_REGISTRY_PUBLIC_URL before using these examples.');
    expect(page).toContain(`docker login ${new URL(PLACEHOLDER_REGISTRY_URL).host}`);
  });

  it('finishes a recorded yank from the version row without yanking the active version', async () => {
    runtime.current = adminRuntime;
    const packageName = '@acme/replaced';
    const route = '/npm/packages/' + encodeURIComponent(packageName) + '?tab=versions';
    await seedRegistryPackage(db.db, { packageName });
    await seedPackageVersion(db.db, '1.0.0', { packageName });
    await runSql(
      db.db`INSERT INTO "audit_logs" ${db.db.insert({
        id: 'evt_replaced',
        eventType: 'npm.package.yank',
        actorType: 'user',
        artifactName: packageName,
        payloadJson: JSON.stringify({
          reason: 'bad',
          yankedVersions: ['1.0.0'],
          r2Keys: ['packages/replaced/old.tgz'],
          quarantinedR2Keys: [],
          quarantine: 'pending',
        }),
      })}`,
    );
    const finish = renderedFields(await (await visit(route)).text(), 'finishPackageYank');
    expect((await post(route, finish)).status).toBe(400);
    expect((await post(route, { ...finish, confirm: 'finishPackageYank' })).status).toBe(303);
    expect(
      db.sqliteDb
        .prepare('SELECT status FROM npm_package_versions WHERE package_name = ?')
        .get(packageName),
    ).toEqual({ status: 'active' });
    const finished = await (await visit(route)).text();
    expect(finished).not.toContain('Finish yank');

    // A finish form rendered before the dedicated action existed must not yank the replacement.
    const yanks = db.sqliteDb.prepare(
      "SELECT count(*) AS n FROM audit_logs WHERE event_type = 'npm.package.yank' AND artifact_name = ?",
    );
    const legacy = await post(route, {
      action: 'yankPackageVersion',
      confirm: 'yankPackageVersion',
      packageName,
      version: '1.0.0',
      reason: 'Finish yank',
    });
    expect(legacy.status).toBe(400);
    expect(await legacy.text()).toContain('Reload it and try again');
    expect(yanks.get(packageName)?.n).toBe(1);

    // The current yank form accepts the same words as an ordinary reason.
    const yank = renderedFields(finished, 'yankPackageVersion');
    const yanked = await post(route, {
      ...yank,
      reason: 'Finish yank',
      confirm: 'yankPackageVersion',
    });
    expect(yanked.status).toBe(303);
    expect(yanks.get(packageName)?.n).toBe(2);
  });

  it('explains an email that changed during sign-in', async () => {
    runtime.current = anonymous;
    const page = await (await visit('/login?error=email_mismatch')).text();
    expect(page).toContain('role="alert"');
    expect(page).toContain('Your sign-in email no longer matches your user.');
  });

  it('offers unlinking an identity only to administrators', async () => {
    await runSql(
      db.db`INSERT INTO "user_identities" ${db.db.insert({
        id: 'idn-member',
        userId: member.id,
        provider: 'okta',
        providerSubject: 'okta-member',
        email: member.email,
      })}`,
    );
    runtime.current = memberRuntime;
    const own = await (await visit('/users/member')).text();
    expect(own).toContain('Inspect');
    expect(own).not.toContain('Unlink identity');
    runtime.current = adminRuntime;
    expect(await (await visit('/users/member')).text()).toContain('Unlink identity');
  });

  it('shows publish instructions only for an active publish operation', async () => {
    runtime.current = adminRuntime;
    const result = await post('/workloads?provider=circleci', {
      action: 'createWorkload',
      provider: 'circleci',
      name: 'Release pipeline',
      description: '',
      readTokenTtlMinutes: '15',
      circleOrganizationId: '94b40e60-cfd5-486f-a04b-507abf27a83d',
      circleProjectId: 'ff4d0d0d-5033-48c5-81e6-7c14a4715837',
      circlePipelineDefinitionId: 'c959a6e7-5b83-4bc1-b46f-37bf13513490',
      circleVcsOrigin: 'github.com/acme/widget',
    });
    const route = result.headers.get('Location') ?? '';
    expect(route).toMatch(/^\/workloads\/wl_/u);
    const view = async () => (await visit(route + '?tab=setup')).text();
    expect(await view()).not.toContain('npm publish --registry');
    const grant = await post(route, {
      action: 'createWorkloadGrant',
      workloadId: route.slice('/workloads/'.length),
      packageName: '@acme/widget',
      permission: 'publish',
      allowPublish: 'true',
    });
    expect(grant.status).toBe(303);
    expect(await view()).toContain('npm publish --registry');
    const access = await (await visit(route + '?tab=access')).text();
    const grantId = access.match(/name="grantId" value="([^"]+)"/u)?.[1] ?? '';
    expect(grantId).toBeTruthy();
    expect(
      (
        await post(route, {
          action: 'updateWorkloadGrant',
          grantId,
          permission: 'publish',
          allowStage: 'true',
        })
      ).status,
    ).toBe(303);
    expect(await view()).not.toContain('npm publish --registry');
  });
});
