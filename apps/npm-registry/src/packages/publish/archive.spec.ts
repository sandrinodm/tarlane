import { applyD1Migrations } from 'cloudflare:test';
import { gzipSync, gunzipSync } from 'node:zlib';
import { beforeAll, expect, it } from 'vitest';

import { packageArchive } from '../../test/archive.ts';
import { testEnv } from '../../test/env.ts';
import { publishDocument, put, get, seedToken, withTarball } from '../../test/npm-fixtures.ts';
import { isStoredPublishTarball } from './tarball-storage.ts';

beforeAll(() => applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS));

it('does not trust a serialized spool handle', () => {
  expect(
    isStoredPublishTarball({
      _tag: 'StoredPublishTarball',
      key: 'key',
      length: 1,
      sha1: '',
      sha512Hex: '',
      sha512Integrity: '',
    }),
  ).toBe(false);
});

it.each(['plain text', 'invalid header', 'truncated tar', 'truncated gzip'] as const)(
  'rejects %s without reserving the version',
  async (kind) => {
    const token = await seedToken('archive');
    const name = 'archive-' + crypto.randomUUID();
    const valid = packageArchive(name, '1.0.0');
    const tar = gunzipSync(valid);
    const invalid = {
      'plain text': new TextEncoder().encode('plain text'),
      'invalid header': gzipSync(new Uint8Array(2048).fill(1)),
      'truncated tar': gzipSync(tar.subarray(0, 513)),
      'truncated gzip': valid.slice(0, -12),
    };
    const bytes = invalid[kind];
    const document = publishDocument(name, '1.0.0');
    expect((await put(token, name, withTarball(document, bytes))).status).toBe(400);
    expect((await get(token, '/' + name)).status).toBe(404);
    expect((await get(token, '/' + name + '/-/' + name + '-1.0.0.tgz')).status).toBe(404);
    expect((await put(token, name, document)).status).toBe(200);
  },
);
