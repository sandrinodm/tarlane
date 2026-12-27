import type { ParsedPublishJsonObject, ParsedPublishJsonValue } from './json-values.ts';

import { isJsonRecord } from '../../runtime/json.ts';
import { metadataTooLarge } from './failures.ts';
import { setProperty } from './json-values.ts';

/**
 * Bounded heap budget for JSON material that must remain after removing the tarball.
 */
export const METADATA_CODE_UNITS = 2 * 1024 * 1024;

/**
 * Maximum raw code units scanned for discarded strings (readme tails and unspooled tarballs).
 */
const MAX_DISCARDED_STRING_UNITS = METADATA_CODE_UNITS;

/**
 * Bounds object and array overhead even when metadata consists of very short values.
 */
const MAX_JSON_VALUES = 100_000;

/**
 * Bounds the values scanned, but not retained, in the manifests of a metadata update.
 */
const MAX_DROPPED_JSON_VALUES = 1_000_000;

/**
 * Tracks what a publish document retains in memory, and drops its version manifests when a document
 * without attachments outgrows the budget.
 */
export class MetadataBudget {
  /**
   * Whether the parser is inside a version manifest, outside its `deprecated` value. That value is
   * kept when manifests are dropped, so it is charged like metadata outside them.
   */
  inManifest = false;

  /**
   * The `versions` object being built, or null before the document reached it.
   */
  versions: ParsedPublishJsonObject | null = null;

  /**
   * Remaining UTF-16 code units available for retained metadata.
   */
  private remainingUnits = METADATA_CODE_UNITS;

  /**
   * Remaining raw code units allowed in discarded readme tails or unspooled tarball strings.
   */
  private remainingDiscardedUnits = MAX_DISCARDED_STRING_UNITS;

  /**
   * Number of retained JSON values in this document.
   */
  private values = 0;

  /**
   * Whether the document has an attachment, which makes it a publish.
   */
  private attachmentSeen = false;

  /**
   * Whether the manifests outgrew the budget and only their `deprecated` values are kept.
   */
  private manifestsDropped = false;

  /**
   * Budget held by the retained manifests, returned when they are dropped.
   */
  private manifestUnits = 0;

  /**
   * Values counted in the retained manifests, returned when they are dropped.
   */
  private manifestValues = 0;

  /**
   * Values scanned in dropped manifests.
   */
  private droppedValues = 0;

  /**
   * Whether the current value belongs to a manifest that is scanned without being retained.
   */
  isDropping(): boolean {
    return this.manifestsDropped && this.inManifest;
  }

  /**
   * Returns what to keep of a manifest that was just read.
   */
  keptManifest(manifest: ParsedPublishJsonValue): ParsedPublishJsonValue {
    return this.manifestsDropped ? deprecationOnly(manifest) : manifest;
  }

  /**
   * Charges retained characters to the shared metadata budget.
   */
  spend(units: number): void {
    if (this.isDropping()) {
      return;
    }

    this.remainingUnits -= units;
    if (this.inManifest) {
      this.manifestUnits += units;
    }

    if (this.remainingUnits < 0) {
      this.dropManifests();
    }
  }

  /**
   * Charges scanned raw characters in discarded strings to the bounded discard budget.
   */
  spendDiscarded(units: number): void {
    this.remainingDiscardedUnits -= units;
    if (this.remainingDiscardedUnits < 0) {
      throw metadataTooLarge();
    }
  }

  /**
   * Counts one value against the limit for retained values, or for scanned ones in a dropped
   * manifest.
   */
  countValue(): void {
    if (this.isDropping()) {
      this.droppedValues += 1;
      if (this.droppedValues > MAX_DROPPED_JSON_VALUES) {
        throw metadataTooLarge();
      }

      return;
    }

    this.values += 1;
    if (this.inManifest) {
      this.manifestValues += 1;
    }

    if (this.values > MAX_JSON_VALUES) {
      this.dropManifests();
    }
  }

  /**
   * Records that the document publishes an attachment, which needs its manifest in full.
   */
  openAttachment(): void {
    if (this.manifestsDropped) {
      throw metadataTooLarge();
    }

    this.attachmentSeen = true;
  }

  /**
   * Makes room by reducing the manifests read so far to their `deprecated` values. Fails when they
   * have to be kept, or when the document is over budget without them.
   */
  private dropManifests(): void {
    if (this.attachmentSeen || this.manifestsDropped) {
      throw metadataTooLarge();
    }

    this.manifestsDropped = true;
    this.remainingUnits += this.manifestUnits;
    this.values -= this.manifestValues;
    this.droppedValues += this.manifestValues;
    if (this.remainingUnits < 0 || this.values > MAX_JSON_VALUES) {
      throw metadataTooLarge();
    }

    const versions = this.versions ?? {};
    for (const [version, manifest] of Object.entries(versions)) {
      setProperty(versions, version, deprecationOnly(manifest));
    }
  }
}

/**
 * Whether a path names a version manifest, `versions.<version>`.
 */
export function isManifestPath(path: ReadonlyArray<string>): boolean {
  return path.length === 2 && path[0] === 'versions';
}

/**
 * Whether a path names a manifest's deprecation message, `versions.<version>.deprecated`.
 */
export function isDeprecationPath(path: ReadonlyArray<string>): boolean {
  return path.length === 3 && path[0] === 'versions' && path[2] === 'deprecated';
}

/**
 * Reduces a manifest to the one field a metadata update may change. Only a string is a deprecation
 * message; any other value means the version is not deprecated.
 */
function deprecationOnly(manifest: ParsedPublishJsonValue): ParsedPublishJsonObject {
  const deprecated = isJsonRecord(manifest) ? manifest.deprecated : undefined;
  return typeof deprecated === 'string' ? { deprecated } : {};
}
