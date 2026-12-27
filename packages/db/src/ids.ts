import { customAlphabet } from 'nanoid';

/**
 * Alphabet used for generated database identifiers.
 */
export const GENERATED_ID_ALPHABET =
  '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/**
 * Default Nano ID length. With 62 symbols this keeps roughly UUID-v4-level entropy.
 */
export const GENERATED_ID_LENGTH = 21;

/**
 * Nano ID generator constrained to the database identifier alphabet and length.
 */
const generateAlphanumericNanoId = customAlphabet(GENERATED_ID_ALPHABET, GENERATED_ID_LENGTH);

/**
 * Prefix format accepted for generated prefixed identifiers.
 */
const prefixedIdPrefix = /^[a-z][a-z0-9]*$/;

/**
 * Generates a random identifier with no special characters.
 */
export function generateId(size = GENERATED_ID_LENGTH): string {
  return generateAlphanumericNanoId(size);
}

/**
 * Generates a prefixed Stripe-style identifier.
 */
export function generatePrefixedId(prefix: string, size = GENERATED_ID_LENGTH): string {
  if (!prefixedIdPrefix.test(prefix)) {
    throw new Error('ID prefix must contain only lowercase ASCII letters and numbers');
  }

  return `${prefix}_${generateId(size)}`;
}
