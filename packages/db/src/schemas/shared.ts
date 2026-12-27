import { Schema } from 'effect';

/**
 * Attach the physical table name and database-supplied defaults to a row schema. Constraints,
 * indexes and default expressions live in the SQL migrations.
 */
export function table<const Fields extends Schema.Struct.Fields, const Key extends keyof Fields>(
  tableName: string,
  fields: Fields,
  defaults: ReadonlyArray<Key>,
) {
  return Object.assign(Schema.Struct(fields), { tableName, defaults });
}

/**
 * Nullable and database-defaulted fields may be omitted on insert.
 */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/**
 * The shape accepted by database mutations.
 */
export type Insert<
  S extends { readonly Type: object; readonly defaults: ReadonlyArray<PropertyKey> },
> = Partial<Mutable<S['Type']>> &
  Pick<
    Mutable<S['Type']>,
    {
      [K in keyof S['Type']]: null extends S['Type'][K]
        ? never
        : K extends S['defaults'][number]
          ? never
          : K;
    }[keyof S['Type']]
  >;
