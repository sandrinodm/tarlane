import { Schema } from 'effect';

/**
 * CouchDB-style change feed.
 */
export const ChangesResponse = Schema.Struct({
  /**
   * Change feed entries emitted since the requested sequence cursor.
   */
  results: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),

  /**
   * Latest sequence number observed in this change feed page.
   */
  last_seq: Schema.Finite,
}).annotate({ identifier: 'ChangesResponse' });

/**
 * Legacy index of readable packages keyed by name, plus `_updated`.
 */
export const AllPackagesResponse = Schema.Record(Schema.String, Schema.Unknown).annotate({
  identifier: 'AllPackagesResponse',
});
