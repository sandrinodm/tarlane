import type { AbbreviatedManifest, JsonObject } from '@tarlane/npm';

import { Schema } from 'effect';

import type { AuthToken } from '../../auth/tokens.ts';
import type { JsonRecord } from '../../runtime/json.ts';
import type { PackageVisibility } from '../visibility.ts';
import type { StoredPublishTarball } from './tarball-storage.ts';

import { RegistryError } from '../../runtime/errors.ts';

/**
 * Input contract for Publish Validation. Routes and scripts use this shape before npm publish
 * activation touches D1 or R2.
 */
type PublishReadmeLimitInput =
  | {
      /**
       * Maximum README size accepted for publish storage. README content is persisted in R2 during
       * activation.
       */
      maxReadmeBytes: number;

      /**
       * Transitional caller compatibility for the previous README limit name.
       */
      maxReadmeBytesInD1?: number;
    }
  | {
      /**
       * Maximum README size accepted for publish storage. README content is persisted in R2 during
       * activation.
       */
      maxReadmeBytes?: number;

      /**
       * Transitional caller compatibility for the previous README limit name.
       */
      maxReadmeBytesInD1: number;
    };

/**
 * Validation input accepted by npm publish activation.
 */
export type PublishValidationInput = PublishReadmeLimitInput & {
  /**
   * Route Package Name field for npm publish activation. The comment records how this value
   * participates in the registry contract.
   */
  routePackageName: string;

  /**
   * Parsed npm package document supplied by the client. This field is part of npm publish
   * activation.
   */
  document: unknown;

  /**
   * Maximum accepted publish document size. The route enforces this before parsing npm package
   * metadata or attachments.
   */
  maxPublishBytes: number;
};

/**
 * Data shape used by npm publish activation. The type documents the boundary between npm-compatible
 * payloads and internal registry code.
 */
export type ValidatedPublish = {
  /**
   * Canonical npm package name after route or document normalization. This field is part of npm
   * publish activation.
   */
  packageName: string;

  /**
   * Lowercase lookup key used for case-insensitive package access. This field is part of npm
   * publish activation.
   */
  normalizedName: string;

  /**
   * Npm scope portion of a scoped package name, or null for unscoped packages. This field is part
   * of npm publish activation.
   */
  scope: string | null;

  /**
   * Public/private visibility used for read authorization. This field is part of npm publish
   * activation.
   */
  visibility: PackageVisibility;

  /**
   * Access value supplied by npm publish clients. Scoped packages use this to choose public or
   * private initial visibility.
   */
  publishAccess: 'public' | 'restricted' | null;

  /**
   * Semver package version associated with this registry row. This field is part of npm publish
   * activation.
   */
  version: string;

  /**
   * Parsed package manifest from the publish document or D1 row. This field is part of npm publish
   * activation.
   */
  manifest: JsonObject;

  /**
   * Install-v1 manifest shape optimized for dependency resolution. This field is part of npm
   * publish activation.
   */
  abbreviatedManifest: AbbreviatedManifest;

  /**
   * Package-level metadata copied from the publish document. This field is part of npm publish
   * activation.
   */
  packageMetadata: {
    description: string | null;
    readme: string | null;
    readmeFilename: string | null;
    homepage: string | null;
    repositoryJson: string | null;
    keywordsJson: string;
    license: string | null;
    authorJson: string | null;

    /**
     * Maintainers sent in the publish document, or null when it has none. npm does not send
     * maintainers, so the stored list is kept.
     */
    maintainersJson: string | null;
  };

  /**
   * Npm dist-tag map associated with the package document. This field is part of npm publish
   * activation.
   */
  distTags: Record<string, string>;

  /**
   * Tarball attachment metadata extracted from the publish document. This field is part of npm
   * publish activation.
   */
  tarball: {
    attachmentName: string;
    contentType: string;
    content: Uint8Array | StoredPublishTarball;
    length: number;
    sha1: string;
    sha512Integrity: string;
  };

  /**
   * Sigstore provenance attachments included in the npm publish document. The registry stores these
   * separately from the package tarball.
   */
  provenanceAttachments: Array<{
    attachmentName: string;
    contentType: string;
    bytes: Uint8Array;
    length: number;
  }>;
};

/**
 * Stable error codes used by npm publish activation. Route handlers map these codes onto
 * npm-compatible HTTP responses.
 */
export type PublishErrorCode =
  | 'E_PUBLISH_INVALID'
  | 'E_PACKAGE_NAME_MISMATCH'
  | 'E_VERSION_INVALID'
  | 'E_VERSION_EXISTS'
  | 'E_REVISION_CONFLICT'
  | 'E_ATTACHMENT_MISSING'
  | 'E_ATTACHMENT_INVALID'
  | 'E_DIGEST_MISMATCH'
  | 'E_UNSUPPORTED_ATTACHMENT'
  | 'E_STORAGE_FAILED'
  | 'E_PAYLOAD_TOO_LARGE'
  | 'E_ORGANIZATION_REQUIRED'
  | 'E_ORGANIZATION_ARCHIVED'
  | 'E_ORGANIZATION_MISMATCH';

/**
 * Message returned when a member token asks to create a public package.
 */
export const PUBLIC_PACKAGE_ADMIN_ONLY =
  'only administrators can publish a new package as public; publish it without --access public';

/**
 * Staged-version approval context verified and consumed atomically inside publish activation.
 */
export type StageApprovalActivation = {
  /**
   * Staged version row id that must still exist and be unexpired when activation commits.
   */
  readonly stageId: string;

  /**
   * Maximum age of a staged version in seconds; rows older than `now - ttlSeconds` fail.
   */
  readonly ttlSeconds: number;

  /**
   * Approving token evaluated against the package publish policy inside the atomic batch.
   */
  readonly approver: AuthToken;

  /**
   * Whether the approver is a distinct active administrator from the stager, satisfying two-person
   * approval under `mfa=publish`.
   */
  readonly approverSatisfiesStrictPolicy: boolean;

  /**
   * Actor attribution written to the `npm.package.stage.approve` audit row in the same batch.
   */
  readonly actor: {
    readonly tokenId: string;
    readonly label: string;
    readonly ipAddress: string | null;
    readonly userAgent: string | null;
  };
};

/**
 * Reason given when a package's publish policy refuses a direct publish.
 */
export const PUBLISH_POLICY_BLOCKED =
  'this package only accepts trusted publishing (npm access set mfa); ' +
  'publish from CI or stage the version for approval';

/**
 * Reason given when a trusted publishing session asks to make a public package private.
 */
export const RESTRICT_NEEDS_MANAGE =
  'trusted publishing cannot make a public package private; ' +
  'remove the restricted access setting or change the access with npm access';

/**
 * Input contract for Activate Publish. Routes and scripts use this shape before npm publish
 * activation touches D1 or R2.
 */
export type ActivatePublishInput = {
  /**
   * Publish field for npm publish activation. The comment records how this value participates in
   * the registry contract.
   */
  publish: ValidatedPublish;

  /**
   * Token row identifier associated with this registry operation. This links npm publish activation
   * back to authentication and audit state.
   */
  tokenId: string | null;

  /**
   * Token that asked for the package to exist and with which visibility. Non-admin tokens may not
   * create a public package. Staged approvals pass the staging token here, not the approver.
   */
  requestedBy?: AuthToken | null;

  /**
   * Audit actor stored with registry mutation events. This field is part of npm publish activation.
   */
  actor?: string | null;

  /**
   * Optional hash of caller IP for privacy-preserving audit trails. This field is part of npm
   * publish activation.
   */
  ipAddress?: string | null;

  /**
   * User-Agent string captured for audit context when available. This field is part of npm publish
   * activation.
   */
  userAgent?: string | null;

  /**
   * Optional staged approval context verified and consumed atomically by the activation batch.
   */
  stageApproval?: StageApprovalActivation | undefined;
};

/**
 * Successful publish activation details.
 */
export type ActivatedPublish = {
  /**
   * New package metadata revision written by the activation batch.
   */
  metadataRev: string;

  /**
   * Final R2 key of the activated tarball.
   */
  tarballKey: string;

  /**
   * Publish attempt row id.
   */
  attemptId: string;
};

/**
 * Raised when publish activation fails after validation.
 *
 * Carries the npm error envelope plus the publish attempt id when a staged attempt was created, so
 * operators and tests can correlate cleanup.
 */
export class PublishActivationError extends Schema.TaggedError<PublishActivationError>()(
  'PublishActivationError',
  {
    /**
     * HTTP status returned to the client.
     */
    status: Schema.Number,

    /**
     * Npm-compatible error family.
     */
    error: Schema.String,

    /**
     * Safe human-readable explanation.
     */
    reason: Schema.String,

    /**
     * Stable publish error code.
     */
    code: Schema.String,

    /**
     * Publish attempt id when one was created before the failure.
     */
    attemptId: Schema.optionalKey(Schema.String),

    /**
     * Operator-only driver message for storage failures; never sent to clients.
     */
    diagnostic: Schema.optionalKey(Schema.String),
  },
) {
  /**
   * Converts the failure to the route-level registry error envelope.
   */
  toRegistryError(): RegistryError {
    return RegistryError.create(this.status, this.error, this.reason, this.code);
  }
}

/**
 * Data shape used by npm publish activation. The type documents the boundary between npm-compatible
 * payloads and internal registry code.
 */
export type PublishDocument = JsonRecord;
