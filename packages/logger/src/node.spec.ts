import { afterEach, describe, expect, it, vi } from '@effect/vitest';
import { Schema } from 'effect';

import { scriptLoggerFor } from './node.ts';

const decodeLine = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));

describe('scriptLoggerFor', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('writes one redacted line synchronously, with the event taking precedence', () => {
    vi.stubEnv('LOG_FORMAT', 'json');
    vi.stubEnv('LOG_LEVEL', 'info');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const scriptLogger = scriptLoggerFor('@tarlane/docker-registry');
    scriptLogger('Info', 'docker.dev.started', 'using dck_0123456789abcdefghijklmno', {
      event: 'overridden',
      port: 8787,
    });

    expect(log).toHaveBeenCalledTimes(1);
    expect(decodeLine(log.mock.calls[0]?.[0])).toMatchObject({
      message: 'using <redacted>',
      service: '@tarlane/docker-registry',
      annotations: { event: 'docker.dev.started', port: 8787 },
    });
  });
});
