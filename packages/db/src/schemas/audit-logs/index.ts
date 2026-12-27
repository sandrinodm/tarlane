import { Schema } from 'effect';

import { table } from '../shared.ts';

/**
 * Append-only product audit logs for auth, registry, maintenance, and artifact ecosystems.
 */
export const auditLogs = table(
  'audit_logs',
  {
    /**
     * Stable audit-log identifier.
     */
    id: Schema.String,

    /**
     * Machine-readable event name such as `auth.login.success` or `npm.package.publish`.
     */
    eventType: Schema.String,

    /**
     * Actor category for the operation.
     */
    actorType: Schema.Literals(['user', 'token', 'oidc', 'system', 'anonymous']),

    /**
     * Dashboard user actor, when the action came from the management dashboard.
     */
    actorUserId: Schema.NullOr(Schema.String),

    /**
     * Registry token actor, when the action came from npm-compatible token auth.
     */
    actorTokenId: Schema.NullOr(Schema.String),

    /**
     * Registry ecosystem for the token actor reference, such as `npm` or `docker`.
     */
    actorTokenKind: Schema.NullOr(Schema.String),

    /**
     * Non-FK token reference for registries that use ecosystem-specific token tables.
     */
    actorTokenRef: Schema.NullOr(Schema.String),

    /**
     * Safe human-readable actor label, such as an email, token name, or hashed OIDC subject.
     */
    actorLabel: Schema.NullOr(Schema.String),

    /**
     * Generic audited target category.
     */
    targetType: Schema.NullOr(Schema.String),

    /**
     * Durable target identifier when one exists.
     */
    targetId: Schema.NullOr(Schema.String),

    /**
     * Artifact ecosystem kind, such as `npm_package`, `docker_image`, or `cargo_crate`.
     */
    artifactKind: Schema.NullOr(Schema.String),

    /**
     * Artifact name, such as an npm package, Docker image, or Cargo crate.
     */
    artifactName: Schema.NullOr(Schema.String),

    /**
     * Artifact version, tag, digest, dist-tag, or ecosystem-specific reference.
     */
    artifactReference: Schema.NullOr(Schema.String),

    /**
     * Client IP address observed for the request.
     */
    ipAddress: Schema.NullOr(Schema.String),

    /**
     * User-Agent observed for the request.
     */
    userAgent: Schema.NullOr(Schema.String),

    /**
     * JSON object with event-specific details. Never store secrets here.
     */
    payloadJson: Schema.String,

    /**
     * Unix timestamp for when the event was recorded.
     */
    createdAt: Schema.Int,
  },
  ['actorType', 'payloadJson', 'createdAt'],
);
