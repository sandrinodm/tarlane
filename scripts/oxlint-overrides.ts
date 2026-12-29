import type { OxlintOverride } from 'vite-plus/lint';

import { BASE_RESTRICTED_IMPORT_PATTERNS } from '@yieldkit/oxlint-config';

/**
 * Shared helpers stay runtime-free except for the form schemas used on both sides.
 */
const effectInShared = {
  /**
   * Exclude direct and scoped Effect dependencies.
   */
  patterns: [
    {
      group: ['effect', 'effect/**', '@effect/**'],
      message: 'Keep shared helpers free of Effect. Shared schemas live in shared/form-schemas.ts.',
    },
  ],
};

/**
 * Server-only modules must stay out of interactive browser roots.
 */
const serverModules = {
  /**
   * Platform bindings, service packages and server-rendered views.
   */
  patterns: [
    {
      group: [
        'node:*',
        'node:*/**',
        'cloudflare:*',
        'cloudflare:*/**',
        '@tarlane/credentials/effect',
        '@tarlane/npm/effect',
        '@tarlane/npm/registry',
        '@tarlane/net/client',
        '@tarlane/net/effect',
        '@tarlane/net/test',
        ...['crypto', 'db', 'storage', 'workers'].flatMap(packagePatterns),
        // Match dashboard UI paths without blocking effect/ui/html and effect/ui/kit.
        '@/ui/**',
        '../ui/**',
        '**/../ui/**',
        '**/src/ui/**',
        '@/server/**',
        '@/features/**',
        '@/app/**',
        '**/server/**',
        '**/features/**',
        '**/app/**',
        '**/*.server',
        '**/*.server.ts',
      ],
      message: 'Keep operations on the Worker. Pass authorized values to the HTML view.',
    },
  ],
};

/**
 * Production code verifies JWTs with `effect/jose`; `jose` stays a devDependency of the web app as
 * the independent oracle that specs and the differential fixture mint and check tokens with.
 */
const joseInProduction = {
  /**
   * Exact `jose` package restriction for production files.
   */
  paths: [
    {
      name: 'jose',
      message: 'Verify and sign JWTs with effect/jose; jose is for specs and test fixtures only.',
    },
  ],
};

/**
 * These services are composed by their consumers. Each can be used without the others.
 */
const servicePackages = ['crypto', 'db', 'net', 'storage', 'workers'];

/**
 * Cover both package entry points and relative imports that bypass them.
 */
function packagePatterns(name: string) {
  return [`@tarlane/${name}`, `@tarlane/${name}/**`, `**/${name}/src/**`];
}

/**
 * Restrict service dependencies while allowing internal imports of a package's own modules.
 */
function serviceBoundary(...allowed: Array<string>) {
  return {
    patterns: [
      {
        group: servicePackages.filter((name) => !allowed.includes(name)).flatMap(packagePatterns),
        message: 'Keep services independent. Compose the required layers in the consuming app.',
      },
    ],
  };
}

/**
 * Builds one `no-restricted-imports` option object for production code from the preset's base
 * patterns plus the workspace-specific rules.
 */
function restrictedImports(
  ...extra: Array<{ patterns?: Array<{ group: Array<string>; message: string }> }>
) {
  return {
    paths: [...joseInProduction.paths],
    patterns: [
      ...BASE_RESTRICTED_IMPORT_PATTERNS,
      ...extra.flatMap((entry) => entry.patterns ?? []),
    ],
  };
}

/**
 * Request bridges, library adapters and browser mounts that execute effects directly.
 */
const effectEdges = [
  'apps/npm-registry/src/api/web-handler.ts',
  'apps/docker-registry/src/app.ts',
  'apps/web/src/server/auth/issuer-http.server.ts',
  // Browser entry points own the lifetime of their embedded Effect UI roots.
  'apps/web/src/browser/image-reference.ts',
  'apps/web/src/browser/select.ts',
  'apps/web/src/browser/finder.ts',
];

/**
 * `@effect/vitest` test block helpers accepted by `vitest/no-standalone-expect`.
 */
const effectVitestBlocks = ['it', 'effectIt'].flatMap((fn) =>
  ['effect', 'live', 'scoped', 'scopedLive'].flatMap((variant) => [
    `${fn}.${variant}`,
    `${fn}.${variant}.each`,
    `${fn}.${variant}.only`,
    `${fn}.${variant}.skip`,
  ]),
);

/**
 * Time and randomness come from `Clock` and `Ids`; outbound requests come from an `HttpClient`.
 */
const clockAndRandomness = [
  {
    object: 'Date',
    property: 'now',
    message: 'Read time through Clock.currentTimeMillis or DateTime.now.',
  },
  { object: 'Math', property: 'random', message: 'Use the Ids service for ids and random bytes.' },
  { object: 'crypto', property: 'randomUUID', message: 'Use the Ids service for ids.' },
  {
    object: 'crypto',
    property: 'getRandomValues',
    message: 'Use the Ids service for random bytes.',
  },
  { object: 'globalThis', property: 'fetch', message: 'Make requests through an HttpClient.' },
];

/**
 * The global `fetch`, as a value or in `typeof fetch`.
 */
const fetchGlobal = {
  /**
   * Global identifier name banned in server modules.
   */
  name: 'fetch',

  /**
   * Guidance directing callers to an Effect `HttpClient`.
   */
  message: 'Make requests through an HttpClient (see layerPublicHttpClient in AGENTS.md).',
};

/**
 * Running an effect belongs to the edges listed in `effectEdges`; elsewhere compose effects.
 */
const effectRuns = (
  'runPromise runPromiseExit runPromiseWith runPromiseExitWith ' +
  'runSync runSyncExit runSyncWith runSyncExitWith runFork runForkWith'
)
  .split(' ')
  .map((property) => ({
    object: 'Effect',
    property,
    message:
      'Run effects at the edge (the route bridge, the scheduled handler); background work goes through runInBackground.',
  }));

/**
 * Server-side source trees checked by the clock, randomness and `fetch` rules.
 */
const serverSources = [
  'apps/npm-registry/src/**',
  'apps/docker-registry/src/**',
  'apps/web/src/server/**',
  'apps/web/src/features/**',
  'apps/web/src/app/**',
  'apps/web/src/ui/**',
  'packages/credentials/src/**',
  'packages/crypto/src/**',
  'packages/db/src/d1.ts',
  'packages/net/src/**',
  'packages/storage/src/**',
  'packages/workers/src/**',
  'apps/cli/src/**',
  'packages/npm/src/**',
  'packages/oci/src/**',
  'packages/trusted-publishing/src/**',
];

/**
 * Monorepo layout rules layered on the shared preset: per-app environments, package boundaries, and
 * Effect runtime edges.
 */
export const LAYOUT_OVERRIDES: Array<OxlintOverride> = [
  {
    // These fixtures supply structural D1 and R2 doubles. Workers declares
    // bindings as classes whose constructors are unavailable outside workerd.
    files: [
      'apps/docker-registry/src/test/d1-spy.ts',
      'apps/npm-registry/src/packages/cleanup/index.spec.ts',
      'apps/npm-registry/src/packages/metadata/index.spec.ts',
      'apps/npm-registry/src/packages/publish/index.spec.ts',
      'apps/npm-registry/src/packages/publish/read-document.spec.ts',
      'apps/web/src/test/bindings.ts',
      // Effect D1 uses module types for the same binding that workerd declares globally.
      'packages/db/src/d1.ts',
      'packages/db/src/test/sqlite.ts',
      'apps/npm-registry/src/test/db.ts',
      'apps/npm-registry/src/oidc/exchange.spec.ts',
      'apps/npm-registry/src/oidc/install-exchange.spec.ts',
      'packages/db/src/d1.spec.ts',
      'packages/db/src/test/database.ts',
      'packages/storage/src/test/storage.ts',
    ],
    rules: { 'typescript/no-unsafe-class-instance-assignment': 'off' },
  },
  {
    // The Cloudflare preset enables React rules everywhere; Effect's `use` trips rules-of-hooks
    // in server code.
    files: [
      'packages/**',
      'apps/cli/**',
      'apps/docker-registry/**',
      'apps/npm-registry/**',
      'apps/web/src/**',
      'scripts/**',
    ],
    rules: { 'react-hooks/rules-of-hooks': 'off' },
  },
  {
    files: [
      'apps/cli/src/index.ts',
      'packages/*/src/index.ts',
      'packages/db/src/schemas/**/index.ts',
    ],
    rules: { 'oxc/no-barrel-file': 'off' },
  },
  {
    // Managed runtimes own a lifetime. Their modules still enforce the Effect.run* restrictions.
    files: [
      ...effectEdges,
      'apps/web/src/server/runtime/layer.server.ts',
      'packages/db/src/test/client.ts',
      'apps/web/src/test/runtime.ts',
      'apps/web/src/test/auth-routes.ts',
    ],
    rules: { 'slop/no-effect-run-outside-entry': 'off' },
  },
  {
    // Sets the ambient `process.env` around stack builds to prove that packaged settings ignore it.
    files: ['apps/cli/src/stack/stack.spec.ts'],
    rules: { 'slop/no-effect-run-outside-entry': 'off' },
  },
  {
    // Bind request context in the web bridge and deployment services in the admin action.
    files: [
      'apps/web/src/server/runtime/bridge.server.ts',
      'apps/cli/src/stack/resources/admin-user.ts',
    ],
    rules: { 'effecttsgo/strict-effect-provide': 'off' },
  },
  {
    files: ['apps/**', 'packages/**'],
    rules: { 'no-restricted-imports': ['error', restrictedImports()] },
  },
  ...servicePackages.map((name): OxlintOverride => ({
    files: [`packages/${name}/src/**`],
    rules: {
      'no-restricted-imports': [
        'error',
        restrictedImports(serviceBoundary(name), {
          patterns: [
            {
              group: ['npm', 'credentials'].flatMap(packagePatterns),
              message: 'Keep package and credential logic in their domain packages.',
            },
          ],
        }),
      ],
    },
  })),
  {
    files: ['packages/credentials/src/**'],
    rules: { 'no-restricted-imports': ['error', restrictedImports(serviceBoundary('crypto'))] },
  },
  {
    files: ['packages/npm/src/registry/**'],
    rules: {
      'no-restricted-imports': ['error', restrictedImports(serviceBoundary('crypto', 'db'))],
    },
  },
  {
    files: ['packages/npm/src/**'],
    excludeFiles: ['packages/npm/src/registry/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        restrictedImports(serviceBoundary(), {
          patterns: [
            {
              group: ['@tarlane/npm/registry', '**/registry/**'],
              message: 'Keep database operations under src/registry/.',
            },
          ],
        }),
      ],
    },
  },
  {
    files: ['**/*.spec.ts', '**/test/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [...BASE_RESTRICTED_IMPORT_PATTERNS],
        },
      ],
    },
  },
  {
    files: ['apps/web/src/shared/**'],
    excludeFiles: ['**/*.spec.ts', 'apps/web/src/shared/form-schemas.ts'],
    rules: {
      'no-restricted-imports': ['error', restrictedImports(effectInShared, serverModules)],
    },
  },
  {
    files: ['apps/web/src/browser/**', 'apps/web/src/shared/form-schemas.ts'],
    excludeFiles: ['**/*.spec.ts'],
    rules: { 'no-restricted-imports': ['error', restrictedImports(serverModules)] },
  },
  {
    files: serverSources,
    excludeFiles: [
      '**/*.spec.ts',
      '**/test/**',
      // The client adapter binds the platform fetch implementation for Effect HTTP.
      'packages/net/src/client.ts',
      'packages/net/src/effect.ts',
      'packages/credentials/src/index.ts',
      'apps/web/src/server/security-headers.ts',
      ...effectEdges,
    ],
    rules: {
      'eslint/no-restricted-properties': ['error', ...clockAndRandomness, ...effectRuns],
      'eslint/no-restricted-globals': ['error', fetchGlobal],
    },
  },
  {
    files: effectEdges,
    rules: {
      'eslint/no-restricted-properties': ['error', ...clockAndRandomness],
      'eslint/no-restricted-globals': ['error', fetchGlobal],
    },
  },
  {
    files: ['packages/credentials/src/index.ts', 'apps/web/src/server/security-headers.ts'],
    rules: {
      'eslint/no-restricted-properties': [
        'error',
        ...clockAndRandomness.filter((entry) => entry.property !== 'getRandomValues'),
        ...effectRuns,
      ],
      'eslint/no-restricted-globals': ['error', fetchGlobal],
    },
  },
  {
    // These adapters supply globalThis.fetch to the HTTP client. Keep all other restrictions.
    files: ['packages/net/src/client.ts', 'packages/net/src/effect.ts'],
    rules: {
      'eslint/no-restricted-properties': [
        'error',
        ...clockAndRandomness.filter((entry) => entry.property !== 'fetch'),
        ...effectRuns,
      ],
    },
  },
  {
    files: ['**/*.spec.ts'],
    rules: {
      'vitest/no-standalone-expect': [
        'error',
        { additionalTestBlockFunctions: effectVitestBlocks },
      ],
    },
  },
];
