import { Ids } from '@tarlane/crypto';
import { ObjectStorage } from '@tarlane/storage';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import type { HookRow } from './model.ts';

import { testEnv } from '../../test/env.ts';
import { runRegistry } from '../../test/run.ts';
import {
  compactHookPayload,
  encodeHookJson,
  MAX_PAYLOAD_BYTES,
  readPayload,
  storePayload,
  utf8ByteLength,
} from './payload.ts';

const SAMPLE_HOOK: HookRow = {
  id: 'hook_payload_size_test',
  type: 'package',
  name: 'payload-cap-pkg',
  endpoint: 'https://hooks.tarlane-test.com/cap',
  secret: 'secret',
  ownerUserId: 'user-1',
  createdByTokenId: 'token-1',
  lastDeliveryAt: null,
  lastResponseCode: null,
  lastDeliverySeq: null,
  deliveredSeq: 0,
  createdAt: 1,
  updatedAt: 1,
};

describe('hook payload size caps', () => {
  it('strips READMEs, then drops versions, then falls back to null when over MAX_PAYLOAD_BYTES', () => {
    const small = { name: 'tiny', versions: { '1.0.0': { name: 'tiny', readme: 'hi' } } };
    expect(compactHookPayload(small)).toBe(small);

    const hugeReadme = {
      name: 'readme-heavy',
      readme: 'r'.repeat(MAX_PAYLOAD_BYTES + 1024),
      versions: {
        '1.0.0': { name: 'readme-heavy', readme: 'v'.repeat(MAX_PAYLOAD_BYTES + 1024) },
      },
    };
    const withoutReadme = compactHookPayload(hugeReadme);
    expect(withoutReadme).not.toBeNull();
    expect(withoutReadme?.readme).toBeUndefined();
    expect(withoutReadme?.versions).toBeDefined();
    expect(utf8ByteLength(encodeHookJson(withoutReadme))).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES);

    const hugeVersions = {
      name: 'versions-heavy',
      'dist-tags': { latest: '1.0.0' },
      versions: {
        '1.0.0': {
          name: 'versions-heavy',
          description: 'd'.repeat(MAX_PAYLOAD_BYTES + 2048),
        },
      },
    };
    const summary = compactHookPayload(hugeVersions);
    expect(summary).toEqual({ name: 'versions-heavy', 'dist-tags': { latest: '1.0.0' } });
    expect(utf8ByteLength(encodeHookJson(summary))).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES);

    const hugeTopLevel = {
      name: 'top-heavy',
      description: 'x'.repeat(MAX_PAYLOAD_BYTES + 2048),
      versions: { '1.0.0': { name: 'top-heavy' } },
    };
    expect(compactHookPayload(hugeTopLevel)).toBeNull();
  });

  it('refuses to store or read hook retry payloads exceeding MAX_PAYLOAD_BYTES', async () => {
    const oversized = 'a'.repeat(MAX_PAYLOAD_BYTES + 1);
    const result = await runRegistry(
      testEnv,
      Effect.gen(function* () {
        const storedKey = yield* storePayload(SAMPLE_HOOK, 'delivery-oversized', oversized);
        const storage = yield* ObjectStorage;
        const ids = yield* Ids;
        const manualKey = `hook-deliveries/oversized-read/${yield* ids.uuid}`;
        yield* storage.put(manualKey, oversized);
        const readBack = yield* readPayload(manualKey);
        yield* storage.deleteQuietly([manualKey]);
        return { storedKey, readBack };
      }),
    );
    expect(result.storedKey).toBeNull();
    expect(result.readBack).toBeNull();
  });
});
