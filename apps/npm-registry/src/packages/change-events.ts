import type { JsonObject } from '@tarlane/npm';

/**
 * Npm hook events a mutation can record on the package row.
 */
export type PackageChangeEvent =
  | 'package:publish'
  | 'package:unpublish'
  | 'package:dist-tag'
  | 'package:dist-tag-rm'
  | 'package:deprecated'
  | 'package:undeprecated';

/**
 * Package row columns written alongside a metadata revision bump to record a change-feed event.
 */
export type PackageChangeEventFields = {
  /**
   * Hook event kind recorded on the package row.
   */
  changeEvent: PackageChangeEvent;

  /**
   * JSON-encoded change payload read by the change-feed trigger.
   */
  changeJson: string;

  /**
   * Metadata revision associated with this change event.
   */
  changeEventRev: string;
};

/**
 * Builds the package columns that record a hook event for one metadata revision. They must be set
 * in the same UPDATE that bumps `metadata_rev`; the change-feed trigger ignores them when
 * `changeEventRev` is stale.
 */
export function changeEventFields(
  metadataRev: string,
  event: PackageChangeEvent,
  change: JsonObject,
): PackageChangeEventFields {
  return { changeEvent: event, changeJson: JSON.stringify(change), changeEventRev: metadataRev };
}
