import { Schema } from 'effect';

/**
 * Documented npm audit request body, shared by both audit routes.
 *
 * It is permissive because the quick audit route ignores its body. The bulk advisory handler reads
 * and validates its own body before it forwards a lookup.
 */
export const AuditRequest = Schema.Record(Schema.String, Schema.Unknown).annotate({
  identifier: 'AuditRequest',
});

/**
 * Bulk advisory response: advisories per package, as the passthrough upstream reports them (empty
 * when none is configured, as this registry has no advisory intelligence of its own).
 */
export const BulkAdvisoriesResponse = Schema.Record(Schema.String, Schema.Unknown).annotate({
  identifier: 'BulkAdvisoriesResponse',
});

/**
 * Vulnerability counts of the quick audit response; every value is zero.
 */
const AuditVulnerabilities = Schema.Struct({
  /**
   * Informational severity vulnerability count.
   */
  info: Schema.Finite,

  /**
   * Low severity vulnerability count.
   */
  low: Schema.Finite,

  /**
   * Moderate severity vulnerability count.
   */
  moderate: Schema.Finite,

  /**
   * High severity vulnerability count.
   */
  high: Schema.Finite,

  /**
   * Critical severity vulnerability count.
   */
  critical: Schema.Finite,
}).annotate({ identifier: 'AuditVulnerabilities' });

/**
 * Metadata block of the quick audit compatibility response.
 */
const AuditMetadata = Schema.Struct({
  /**
   * Per-severity vulnerability totals.
   */
  vulnerabilities: AuditVulnerabilities,

  /**
   * Count of production dependencies audited.
   */
  dependencies: Schema.Finite,

  /**
   * Count of development dependencies audited.
   */
  devDependencies: Schema.Finite,

  /**
   * Count of optional dependencies audited.
   */
  optionalDependencies: Schema.Finite,

  /**
   * Total dependency count audited across all categories.
   */
  totalDependencies: Schema.Finite,
}).annotate({ identifier: 'AuditMetadata' });

/**
 * Npm quick audit compatibility response.
 */
export const QuickAuditResponse = Schema.Struct({
  /**
   * Recommended remediation actions returned by npm audit.
   */
  actions: Schema.Array(Schema.Unknown),

  /**
   * Advisory details keyed by advisory identifier.
   */
  advisories: Schema.Record(Schema.String, Schema.Unknown),

  /**
   * Muted advisories excluded from the report.
   */
  muted: Schema.Array(Schema.Unknown),

  /**
   * Summary dependency and vulnerability counts for the audit run.
   */
  metadata: AuditMetadata,

  /**
   * Identifier assigned to the audit run.
   */
  runId: Schema.String,
}).annotate({ identifier: 'QuickAuditResponse' });
