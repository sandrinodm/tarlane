import { Schema } from 'effect';

import type { StoredPublishTarball } from './tarball-storage.ts';

/**
 * Schema for JSON atomic values (null, boolean, or number) parsed from raw JSON text.
 */
const JsonAtomSchema = Schema.fromJsonString(
  Schema.Union([Schema.Null, Schema.Boolean, Schema.Number]),
);

/**
 * Decoder for JSON atomic values using Effect Schema.
 */
export const decodeJsonAtom = Schema.decodeUnknownOption(JsonAtomSchema);

/**
 * Primitive JSON atom produced by the streaming publish parser.
 */
export type ParsedJsonAtom = null | boolean | number;

/**
 * Object value produced by the streaming publish parser, where inline tarball data may have been
 * spooled into a {@link StoredPublishTarball}.
 */
export type ParsedPublishJsonObject = { [key: string]: ParsedPublishJsonValue };

/**
 * Any JSON value produced by the streaming publish parser, with inline `.tgz` attachment data
 * replaced by a registry-owned {@link StoredPublishTarball} when spooled.
 */
export type ParsedPublishJsonValue =
  | ParsedJsonAtom
  | string
  | StoredPublishTarball
  | Array<ParsedPublishJsonValue>
  | ParsedPublishJsonObject;

/**
 * Sets an own property, also for names such as **proto** that plain assignment would treat
 * specially.
 */
export function setProperty(
  target: ParsedPublishJsonObject,
  key: string,
  value: ParsedPublishJsonValue,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}
