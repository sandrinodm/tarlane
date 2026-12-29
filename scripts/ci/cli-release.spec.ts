import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import cliManifest from '../../apps/cli/package.json' with { type: 'json' };
import { assertNpmPackReport, assertReleaseRef, assertReleaseRepository } from './cli-release.ts';

const workflowsDir = resolve(import.meta.dirname, '../../.github/workflows');

const release = {
  ref: 'refs/tags/cli-v1.2.3',
  repository: 'sandrinodm/tarlane',
  version: '1.2.3',
};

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

describe('assertReleaseRef', () => {
  it.each([
    ['a matching release tag', release],
    [
      'a pull request from a fork',
      { ...release, ref: 'refs/pull/7/merge', repository: 'fork/tarlane' },
    ],
    ['a branch', { ...release, ref: 'refs/heads/main', version: '9.9.9' }],
  ])('accepts %s', (_label, options) => {
    expect(() => {
      assertReleaseRef(options);
    }).not.toThrow();
  });

  it('rejects a tag for another version', () => {
    expect(() => {
      assertReleaseRef({ ...release, version: '1.2.4' });
    }).toThrow('does not match apps/cli/package.json');
  });

  it('rejects a release tag in another repository', () => {
    expect(() => {
      assertReleaseRef({ ...release, repository: 'fork/tarlane' });
    }).toThrow('is released from sandrinodm/tarlane');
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

  it('runs the packaging checks for every bundled input', () => {
    const [pullRequest = ''] = readWorkflow('cli-release.yml').split('  push:');
    for (const path of [
      'apps/**',
      'packages/**',
      'scripts/ci/**',
      'LICENSE',
      'THIRD_PARTY_NOTICES.md',
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
    ]) {
      expect(pullRequest).toContain(`- '${path}'\n`);
    }
  });

  it('releases only tagged commits on main that pass the full suite', () => {
    const [, job = ''] = readWorkflow('cli-release.yml').split('  build-and-verify:\n');
    const [verifyJob = '', publishJob = ''] = job.split('\n  publish:\n');
    const steps = verifyJob.split(/^ {6}(?=- )/gmu);
    const position = (text: string) => steps.findIndex((step) => step.includes(text));
    const checkout = position('uses: actions/checkout@');
    const ancestry = position('if ! git merge-base --is-ancestor HEAD origin/main; then\n');
    const install = position('run: pnpm install --frozen-lockfile\n');
    const verify = position('run: pnpm verify\n');
    const suite = position('run: pnpm test\n');
    const upload = position('uses: actions/upload-artifact@');

    expect(steps[checkout]).toContain('fetch-depth: 0\n');
    expect(steps[checkout]).toContain('persist-credentials: false\n');
    expect(steps[ancestry]).toContain('exit 1\n');
    const order = [checkout, ancestry, install, verify, suite, upload];
    expect(order).not.toContain(-1);
    expect(order).toEqual(order.toSorted((left, right) => left - right));
    for (const guard of [ancestry, verify, suite]) {
      expect(steps[guard]).toContain("        if: startsWith(github.ref, 'refs/tags/cli-v')\n");
    }

    expect(verifyJob).not.toContain('continue-on-error');
    expect(publishJob).toContain('    needs: build-and-verify\n');
  });

  it('publishes only the downloaded tarball, through an explicit local path', () => {
    const workflow = readWorkflow('cli-release.yml');
    expect(workflow.match(/npm publish .*/gu)).toEqual([
      'npm publish "${tarballs[0]}" --provenance --access public',
    ]);
    expect(workflow).toContain('tarballs=(./dist-release/*.tgz)');
  });
});
