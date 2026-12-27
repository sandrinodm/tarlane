import { makeTestLogger } from '@yieldkit/logger/testing';

import type { Service } from './index.ts';

import { redaction } from './index.ts';

/**
 * Capture structured records using the same sensitive fields and text filters as production.
 */
export function testLogger(service: Service) {
  return makeTestLogger({ service, redaction });
}
