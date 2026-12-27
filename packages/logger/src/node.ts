import type { LogFields } from '@yieldkit/logger';
import type { LogLevel } from 'effect';

import { LoggerLive, logWithFields } from '@yieldkit/logger';
import { ManagedRuntime } from 'effect';

import type { Service } from './index.ts';

import { redaction } from './index.ts';

/**
 * Node command entry point for synchronous child-process callbacks. LoggerLive reads the process
 * logging options once. Importing the Worker entry point never starts this runtime.
 */
export function scriptLoggerFor(service: Service) {
  const runtime = ManagedRuntime.make(LoggerLive({ service, redaction }));
  return (level: LogLevel.Severity, event: string, message: string, fields?: LogFields) =>
    runtime.runSync(logWithFields(level, message, { ...fields, event }));
}
