import { HttpApiBuilder } from 'effect/http-api';

import { RegistryApi } from '../../api/api.ts';
import { respond } from '../../api/respond.ts';
import { handleBulkAudit, handleQuickAudit } from './index.ts';

/**
 * Handlers for the audit group. The bodies are not read: the routes forward or refuse without
 * interpreting the dependency graph.
 */
export const AuditHandlers = HttpApiBuilder.group(RegistryApi, 'audit', (handlers) =>
  handlers
    .handleRaw('postNpmV1SecurityAdvisoriesBulk', () => respond(handleBulkAudit))
    .handleRaw('postNpmV1SecurityAuditsQuick', () => respond(handleQuickAudit)),
);
