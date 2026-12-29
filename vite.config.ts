import { fmtConfig } from '@yieldkit/oxlint-config';
import oxlintConfig from '@yieldkit/oxlint-config/effect';
import { defineConfig } from 'vite-plus';

import { LAYOUT_OVERRIDES } from './scripts/oxlint-overrides.ts';

/**
 * Package scopes whose subpath imports are checked like local files by the `slop/*` import rules.
 */
const WORKSPACE_IMPORT_OPTIONS = { workspaceScopes: ['@tarlane/'] };

/**
 * Generated, vendored, and tool-owned paths that lint and format must skip.
 */
const EXTRA_IGNORE_PATTERNS = [
  '.agents/**',
  '.claude/**',
  '**/.wrangler/**',
  '.worktrees/**',
  '**/coverage/**',
  // Vitest writes these two files and compares them byte for byte.
  'apps/docker-registry/reference/docker-registry-api.openapi.json',
  'apps/npm-registry/openapi.json',
  '**/worker-configuration.d.ts',
];

/**
 * Generated package and Worker output should not invalidate the root checks after a local build.
 */
const CACHE_EXCLUSIONS = ['!**/dist/**', '!**/.wrangler/**'];

export default defineConfig({
  fmt: {
    ...fmtConfig,
    ignorePatterns: [
      ...fmtConfig.ignorePatterns,
      ...EXTRA_IGNORE_PATTERNS,

      // Migrations are append-only history; applied SQL stays exactly as it was run.
      'packages/db/src/migrations/**/*.sql',
    ],
    sortImports: {
      ...fmtConfig.sortImports,
      internalPattern: ['@tarlane/*', ...fmtConfig.sortImports.internalPattern],
    },
  },

  lint: {
    ...oxlintConfig,
    ignorePatterns: [...oxlintConfig.ignorePatterns, ...EXTRA_IGNORE_PATTERNS],
    rules: {
      ...oxlintConfig.rules,
      'import/extensions': ['error', 'always', { ignorePackages: true }],
      'import/no-unassigned-import': ['error', { allow: ['**/*.css'] }],
      // Allow protocol-defined (npm wire format)
      // underscore-prefixed properties in addition to Effect's `_tag`/`_tags`.
      'eslint/no-underscore-dangle': [
        'error',
        {
          allow: ['_tag', '_tags', '_id', '_rev', '_attachments', '_npmUser', '_updated'],
        },
      ],
      'slop/kebab-case-imports': ['error', WORKSPACE_IMPORT_OPTIONS],
      'slop/no-tests-directory': ['error', WORKSPACE_IMPORT_OPTIONS],
      // The Workers rely on Effect APIs marked unstable, including HTTP, SQL and JOSE.
      'effecttsgo/unstable-api-usage': 'off',
      'effecttsgo/experimental-api-usage': 'off',
      // Intentionally off across the repo (see `packages/ts-config/tsconfig.base.json` and `AGENTS.md`).
      'effecttsgo/schema-class-missing-brand': 'off',
      'effecttsgo/schema-number': 'off',
    },
    overrides: [...oxlintConfig.overrides, ...LAYOUT_OVERRIDES],
  },

  check: {
    fmt: true,
    lint: true,
  },

  staged: {
    '*': 'effect-tsgo vp check --fix',
  },

  run: {
    enablePrePostScripts: true,
    cache: {
      tasks: true,
      scripts: false,
    },
    tasks: {
      'check:repo': {
        command: 'effect-tsgo vp check',
        cache: {
          input: [{ auto: true }, ...CACHE_EXCLUSIONS],
        },
      },
      'verify:workspace': {
        command: ['vp run check:repo', 'pnpm typecheck', 'knip --no-progress', 'pnpm peers check'],
        // TypeScript tracks its own per-project build state.
        cache: false,
      },
      'test:workspace': {
        command: 'vp run --filter "@tarlane/*" --cache test',
        cache: false,
      },
    },
  },
});
