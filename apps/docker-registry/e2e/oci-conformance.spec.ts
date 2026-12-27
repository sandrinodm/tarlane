import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beforeAll, expect, it } from 'vitest';

import type { LocalRegistry } from './registry.ts';

import { startRegistry } from './registry.ts';
import { run } from './run.ts';

/**
 * Release of the OCI distribution-spec conformance suite the registry is checked against. Newer
 * releases add tests.
 */
const SUITE_REF = 'v1.1.1';

/**
 * Commit `SUITE_REF` points at, so a moved tag cannot change what runs.
 */
const SUITE_COMMIT = 'a139cc423184af6078077b9b7ee336eddbd03f8f';

/**
 * Directory that receives the suite's HTML and JUnit reports.
 */
const reportDir = resolve(import.meta.dirname, '../conformance-report');

let directory: string;
let registry: LocalRegistry;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'tarlane-oci-e2e-'));
  await rm(reportDir, { force: true, recursive: true });
  // The suite writes no HTML report when the directory is missing.
  await mkdir(reportDir);
  registry = await startRegistry();
  return async () => {
    await registry.close();
    await rm(directory, { force: true, recursive: true });
  };
});

it(`passes the OCI distribution-spec conformance suite ${SUITE_REF}`, async () => {
  const report = await run(await buildSuite(), [], {
    env: {
      OCI_ROOT_URL: registry.url,
      OCI_NAMESPACE: 'conformance/main',
      OCI_CROSSMOUNT_NAMESPACE: 'conformance/crossmount',
      OCI_USERNAME: 'conformance',
      OCI_PASSWORD: registry.password,
      OCI_TEST_PULL: '1',
      OCI_TEST_PUSH: '1',
      OCI_TEST_CONTENT_DISCOVERY: '1',
      OCI_TEST_CONTENT_MANAGEMENT: '1',
      // Mounts without `from` start a normal upload rather than searching other repositories, so
      // the suite expects 202 for them.
      OCI_AUTOMATIC_CROSSMOUNT: '0',
      OCI_HIDE_SKIPPED_WORKFLOWS: '0',
      OCI_REPORT_DIR: reportDir,
    },
  });
  // Without a workflow's variable the suite skips it and still exits successfully.
  expect(report).toMatch(/Ran 75 of 79 Specs/);
  await expect(readdir(reportDir)).resolves.toEqual(
    expect.arrayContaining(['junit.xml', 'report.html']),
  );
});

/**
 * Builds the pinned suite with Go and returns the path of its binary.
 */
async function buildSuite(): Promise<string> {
  const source = join(directory, 'distribution-spec');
  const repository = 'https://github.com/opencontainers/distribution-spec.git';
  await run('git', ['clone', '--quiet', '--depth', '1', '--branch', SUITE_REF, repository, source]);
  const commit = await run('git', ['-C', source, 'rev-parse', 'HEAD']);
  expect(commit).toContain(SUITE_COMMIT);

  const binary = join(directory, 'conformance.test');
  await run('go', ['-C', join(source, 'conformance'), 'test', '-c', '-o', binary]);
  return binary;
}
