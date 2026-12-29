import { compatibility, dockerLimits, npmLimits } from '@tarlane/workers/defaults';
import { join } from 'node:path';

import { repo } from './repo-files.mjs';

/**
 * Builds the wrangler config of one Worker, with an empty local D1 database and R2 bucket. The
 * bindings have the names that the Workers expect.
 */
function workerConfig({ name, migrationsDir, ...config }) {
  return {
    name,
    ...config,
    compatibility_date: compatibility.date,
    compatibility_flags: compatibility.flags,
    d1_databases: [
      {
        binding: 'DB',
        database_name: name,
        database_id: '00000000-0000-0000-0000-000000000000',
        migrations_dir: migrationsDir,
      },
    ],
    r2_buckets: [{ binding: 'BUCKET', bucket_name: name }],
  };
}

/**
 * Whether a response has a content type that contains `type`. An HTML fallback can answer 200 for a
 * missing asset and leave the dashboard without styles or scripts.
 */
function hasContentType(type) {
  return ({ headers }) => headers.get('content-type')?.includes(type) === true;
}

/**
 * The three Workers with placeholder settings, for the given entry modules. `probes` are the
 * requests that must succeed, and `scheduled` is set for the Workers that export a `scheduled`
 * handler.
 */
export function workerTargets({ dockerMain, npmMain, webMain, webAssetsDir, migrationsDir }) {
  return {
    docker: {
      label: 'docker registry',
      config: workerConfig({
        name: 'check-docker',
        main: dockerMain,
        migrationsDir,
        vars: {
          DOCKER_REGISTRY_PUBLIC_URL: 'https://docker.example.test',
          DOCKER_REGISTRY_SERVICE: 'docker.example.test',
          DOCKER_REQUIRE_AUTH: 'true',
          DOCKER_ENABLE_DELETE: 'false',
          ...dockerLimits,
        },
      }),
      probes: [
        {
          path: '/v2/',
          status: 401,
          accepts: ({ headers }) => /^Bearer\s/iu.test(headers.get('www-authenticate') ?? ''),
        },
      ],
      scheduled: true,
    },
    npm: {
      label: 'npm registry',
      config: workerConfig({
        name: 'check-npm',
        main: npmMain,
        migrationsDir,
        vars: {
          NPM_REGISTRY_PUBLIC_URL: 'https://npm.example.test',
          OIDC_AUDIENCE: 'npm:npm.example.test',
          OIDC_REPLAY_HASH_SECRET: 'placeholder-replay-secret',
          REGISTRY_REQUIRE_AUTH: 'true',
          PRIVATE_NOT_FOUND_MODE: 'hide',
          ...npmLimits,
        },
      }),
      probes: [
        {
          path: '/-/ping',
          status: 401,
          accepts: ({ body }) => body.includes('"E_AUTH_REQUIRED"'),
        },
      ],
      scheduled: true,
    },
    web: {
      label: 'dashboard',
      config: workerConfig({
        name: 'check-web',
        main: webMain,
        migrationsDir,
        assets: { directory: webAssetsDir },
        vars: {
          APP_PUBLIC_URL: 'http://localhost',
          NPM_REGISTRY_PUBLIC_URL: 'https://npm.example.test',
          DOCKER_REGISTRY_PUBLIC_URL: 'https://docker.example.test',
          DOCKER_ENABLE_DELETE: 'false',
          OIDC_AUDIENCE: 'npm:npm.example.test',
          SESSION_SECRET: 'placeholder-session-secret-0123456789',
          GOOGLE_CLIENT_ID: 'placeholder-google-id',
          GOOGLE_CLIENT_SECRET: 'placeholder-google-secret',
          GITHUB_CLIENT_ID: '',
          GITHUB_CLIENT_SECRET: '',
        },
      }),
      probes: [
        { path: '/login', status: 200 },
        { path: '/dashboard.js', status: 200, accepts: hasContentType('javascript') },
        { path: '/registry.css', status: 200, accepts: hasContentType('text/css') },
      ],
      scheduled: false,
    },
  };
}

/**
 * The Workers of this checkout. The dashboard runs from its last build in `apps/web/dist`.
 */
export const sourceTargets = workerTargets({
  dockerMain: join(repo, 'apps/docker-registry/src/index.ts'),
  npmMain: join(repo, 'apps/npm-registry/src/index.ts'),
  webMain: join(repo, 'apps/web/dist/server/server.js'),
  webAssetsDir: join(repo, 'apps/web/dist/client'),
  migrationsDir: join(repo, 'packages/db/src/migrations'),
});
