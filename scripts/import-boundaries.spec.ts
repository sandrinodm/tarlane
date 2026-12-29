import { Schema } from 'effect';
import { spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';

const LintReport = Schema.fromJsonString(
  Schema.Struct({
    diagnostics: Schema.Array(
      Schema.Struct({
        code: Schema.String,
        filename: Schema.String,
        labels: Schema.Array(Schema.Struct({ span: Schema.Struct({ line: Schema.Number }) })),
        message: Schema.String,
      }),
    ),
  }),
);

const repo = resolve(import.meta.dirname, '..');

// Linting with type information loads every project the probes belong to.
const LINT_TIMEOUT_MS = 120_000;

const serverImports = [
  '@/features/tokens/page.ts',
  '../features/tokens/page.ts',
  '../app/layout.ts',
  '../server/security-headers.ts',
  '../server/ids.server.ts',
  '@/ui/document.ts',
  '../ui/elements.ts',
  'node:fs',
  'node:fs/promises',
  'cloudflare:workers',
  '@tarlane/credentials/effect',
  '@tarlane/npm/effect',
  '@tarlane/npm/registry',
  '@tarlane/db/d1',
  '@tarlane/net/client',
  '@tarlane/workers/http-server',
];

const boundaries = [
  {
    directory: 'apps/web/src/browser',
    blocked: serverImports,
    allowed: ['./table-model.ts', 'effect/ui/html', 'effect/ui/kit', '@tarlane/oci'],
  },
  {
    directory: 'apps/web/src/shared',
    blocked: [...serverImports, 'effect', 'effect/ui/html'],
    allowed: ['@/input-limits.ts', '@tarlane/oci'],
  },
  {
    directory: 'packages/db/src',
    blocked: ['@tarlane/npm', '@tarlane/workers'],
    allowed: ['./sql.ts'],
  },
  {
    directory: 'packages/crypto/src',
    blocked: ['@tarlane/credentials', '@tarlane/db/d1'],
    allowed: ['./ids.ts'],
  },
  {
    directory: 'packages/net/src',
    blocked: ['@tarlane/npm/registry', '@tarlane/workers'],
    allowed: ['./effect.ts'],
  },
  {
    directory: 'packages/storage/src',
    blocked: ['@tarlane/db', '@tarlane/net/client'],
    allowed: ['./storage.ts'],
  },
  {
    directory: 'packages/workers/src',
    blocked: ['@tarlane/storage', '../../db/src/d1.ts'],
    allowed: ['./request.ts'],
  },
  {
    directory: 'packages/credentials/src',
    blocked: ['@tarlane/db/d1', '@tarlane/workers'],
    allowed: ['@tarlane/crypto'],
  },
  {
    directory: 'packages/npm/src/search',
    blocked: ['@tarlane/db/sql', '@tarlane/crypto', '../registry/index.ts'],
    allowed: ['../names.ts'],
  },
  {
    directory: 'packages/npm/src/registry',
    blocked: ['@tarlane/storage', '@tarlane/workers'],
    allowed: ['@tarlane/db/sql'],
  },
];

const runtimeDirectories = [
  'apps/npm-registry/src/runtime',
  'apps/docker-registry/src/runtime',
  'apps/web/src/server/runtime',
];

const allowedProbe = (directory: string) => `${directory}/boundary-allowed-probe.ts`;
const blockedProbe = (directory: string) => `${directory}/boundary-blocked-probe.ts`;
const runtimeProbe = (directory: string) => `${directory}/boundary-runtime-probe.ts`;

// Oxlint picks its overrides by path, so the probes have to sit in the folders they check. Fixed
// names let the next run clean up after an interrupted one.
const probes = new Map([
  ...boundaries.flatMap(({ directory, allowed, blocked }): Array<[string, string]> => [
    [allowedProbe(directory), importSource(allowed)],
    [blockedProbe(directory), importSource(blocked)],
  ]),
  ...runtimeDirectories.map((directory): [string, string] => [
    runtimeProbe(directory),
    "import { Effect } from 'effect';\nEffect.runSync(Effect.void);\nEffect.runPromise(Effect.void);\n",
  ]),
]);

let diagnostics: (typeof LintReport.Type)['diagnostics'] = [];

/**
 * Puts one import on each line, so a diagnostic's line number identifies the specifier.
 */
function importSource(specifiers: Array<string>) {
  const imports = specifiers.map(
    (specifier, index) => `import * as m${index} from '${specifier}';`,
  );
  const names = specifiers.map((_, index) => `m${index}`);
  return `${imports.join('\n')}\nexport { ${names.join(', ')} };\n`;
}

function lint(paths: Array<string>) {
  const result = spawnSync(
    'pnpm',
    ['exec', 'effect-tsgo', 'vp', 'lint', '--format=json', ...paths],
    { cwd: repo, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  // Status 1 means that lint ran and reported errors, which the blocked probes always cause.
  if (result.status !== 1) {
    throw new Error(`Lint exited with ${result.status}\n${result.stdout}\n${result.stderr}`);
  }

  return Schema.decodeSync(LintReport)(result.stdout).diagnostics;
}

function reported(filename: string, code: string) {
  return diagnostics.filter((entry) => entry.filename === filename && entry.code === code);
}

beforeAll(() => {
  for (const [path, source] of probes) {
    writeFileSync(join(repo, path), source);
  }

  diagnostics = lint([...probes.keys()]);
}, LINT_TIMEOUT_MS);

afterAll(() => {
  for (const path of probes.keys()) {
    rmSync(join(repo, path), { force: true });
  }
});

describe('import boundaries', () => {
  it.each(boundaries)('blocks restricted imports in $directory', ({ directory, blocked }) => {
    const lines = new Set(
      reported(blockedProbe(directory), 'eslint(no-restricted-imports)').map(
        (entry) => entry.labels[0]?.span.line,
      ),
    );
    expect(blocked.filter((_, index) => !lines.has(index + 1))).toEqual([]);
  });

  it.each(boundaries)('accepts the allowed imports in $directory', ({ directory }) => {
    // A namespace import of a package entry point also counts as a barrel file.
    const unexpected = diagnostics.filter(
      (entry) => entry.filename === allowedProbe(directory) && entry.code !== 'oxc(no-barrel-file)',
    );
    expect(unexpected).toEqual([]);
  });

  it.each(runtimeDirectories)('blocks running effects in %s', (directory) => {
    const messages = reported(runtimeProbe(directory), 'eslint(no-restricted-properties)')
      .map((entry) => entry.message)
      .join('\n');
    expect(messages).toContain('Effect.runSync');
    expect(messages).toContain('Effect.runPromise');
  });
});
