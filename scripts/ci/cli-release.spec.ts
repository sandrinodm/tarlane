import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import cliManifest from '../../apps/cli/package.json' with { type: 'json' };
import { assertNpmPackReport, assertReleaseRepository } from './cli-release.ts';

const workflowsDir = resolve(import.meta.dirname, '../../.github/workflows');

function readWorkflow(name: string) {
  return readFileSync(join(workflowsDir, name), 'utf8');
}

describe('assertReleaseRepository', () => {
  it('accepts the source manifest that the build copies', () => {
    expect(() => {
      assertReleaseRepository(cliManifest);
    }).not.toThrow();
  });

  it.each([
    ['missing metadata', {}],
    [
      'another repository',
      { repository: { ...cliManifest.repository, url: 'git+https://github.com/fork/tarlane.git' } },
    ],
    ['another directory', { repository: { ...cliManifest.repository, directory: 'packages/npm' } }],
  ])('rejects %s', (_label, manifest) => {
    expect(() => {
      assertReleaseRepository(manifest);
    }).toThrow('must declare repository');
  });
});

describe('assertNpmPackReport', () => {
  const tarball = new TextEncoder().encode('tarball bytes');
  const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`;
  const entry = { name: '@tarlane/cli', version: '1.2.3', integrity };

  it('accepts the package npm read from the tarball', () => {
    expect(() => {
      assertNpmPackReport({ report: JSON.stringify([entry]), tarball, version: '1.2.3' });
    }).not.toThrow();
  });

  it.each([
    ['another version', [{ ...entry, version: '1.2.4' }], 'unexpected package'],
    ['other bytes', [{ ...entry, integrity: 'sha512-other' }], 'different bytes'],
    ['an empty report', [], ''],
  ])('rejects %s', (_label, report, message) => {
    expect(() => {
      assertNpmPackReport({ report: JSON.stringify(report), tarball, version: '1.2.3' });
    }).toThrow(message);
  });
});

describe('workflows', () => {
  it('pins every action to a full commit SHA, with one SHA per release', () => {
    const references = readdirSync(workflowsDir).flatMap((name) =>
      Array.from(
        readWorkflow(name).matchAll(/\buses: (.+)$/gmu),
        ([, reference = '']) => reference,
      ),
    );
    expect(references).not.toEqual([]);
    expect(
      references.filter((reference) => !/^[\w./-]+@[\da-f]{40} # v\d+\.\d+\.\d+$/u.test(reference)),
    ).toEqual([]);

    const pins = new Set(references);
    const releases = new Set(references.map((reference) => reference.replace(/@[\da-f]+/u, '')));
    expect(pins.size).toBe(releases.size);
  });

  it('publishes only from a GitHub release', () => {
    const [, triggers = ''] = /^on:\n(.*?)^\S/msu.exec(readWorkflow('publish.yml')) ?? [];
    expect(triggers).toBe('  release:\n    types: [published]\n\n');
  });

  it('gives the publishing credential to one job that runs no repository code', () => {
    const workflow = readWorkflow('publish.yml');
    const [before = '', publishJob = ''] = workflow.split('\n  publish:\n');
    expect(before).not.toContain('id-token');
    expect(publishJob).toContain('      id-token: write\n');
    expect(publishJob).toContain('    needs: [verify, build, smoke]\n');
    expect(publishJob).toContain('    environment: npm\n');
    expect(publishJob).not.toMatch(/actions\/checkout|pnpm|npm (?:install|ci|exec)|npx/u);
    expect(publishJob).toContain('sha256sum --check --strict\n');
    expect(workflow.match(/npm publish .*/gu)).toEqual([
      'npm publish "$RUNNER_TEMP/$TARBALL" --access public --provenance --ignore-scripts',
    ]);
  });

  it('restores no cache in the release and never skips a failed step', () => {
    const workflow = readWorkflow('publish.yml');
    expect(workflow).not.toMatch(/continue-on-error|cache: pnpm|actions\/cache/u);
    expect(workflow.match(/uses: actions\/setup-node@/gu)).toHaveLength(
      workflow.match(/package-manager-cache: false/gu)?.length ?? 0,
    );
  });
});
