import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

/**
 * Source root, for resolving `@/` imports.
 */
const SRC = resolve(import.meta.dirname, '..');

/**
 * Value imports of a module, in source order. Type-only imports are erased and never reach a
 * bundle, so they are left out.
 */
function valueImports(file: string): Array<string> {
  const source = readFileSync(file, 'utf8');
  const pattern =
    /^(import|export)\s+(?!type\s)[^;]*?from\s+'([^']+)'|^import\s+'([^']+)'|import\(\s*'([^']+)'\s*\)/gmu;
  return [...source.matchAll(pattern)].map((match) => match[2] ?? match[3] ?? match[4] ?? '');
}

type ImportClosure = { files: Array<string>; packages: Array<string> };

/**
 * Every module and package a file reaches through value imports, following `@/` and relative paths.
 */
function importClosure(entry: string): ImportClosure {
  const files = new Set<string>();
  const packages = new Set<string>();
  const pending = [entry];
  while (pending.length > 0) {
    const file = pending.pop() ?? '';
    if (files.has(file)) {
      continue;
    }

    files.add(file);
    for (const specifier of valueImports(file)) {
      if (specifier.startsWith('@/')) {
        pending.push(resolve(SRC, specifier.slice(2)));
      } else if (specifier.startsWith('.')) {
        pending.push(resolve(dirname(file), specifier));
      } else {
        packages.add(specifier);
      }
    }
  }

  return {
    files: [...files].map((file) => file.slice(SRC.length + 1)).toSorted(),
    packages: [...packages].toSorted(),
  };
}

describe('bundle boundary', () => {
  it('only ships browser modules and public dependencies to the dashboard', () => {
    const closure = importClosure(resolve(SRC, 'browser/entry.ts'));
    expect(closure.files.filter((file) => !file.startsWith('browser/'))).toEqual([]);
    expect(closure.packages).toEqual([
      '@tarlane/oci',
      'effect',
      'effect/ui',
      'effect/ui/html',
      'effect/ui/kit',
    ]);
  });
});
