import { Option, Schema } from 'effect';

import type { ParsedIpAddress } from './ip.ts';

import { parseIpAddress } from './ip.ts';

/**
 * Decoder for a JSON-encoded array of CIDR range strings.
 */
const decodeCidrArrayJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

/**
 * A parsed IPv4 or IPv6 CIDR range.
 */
export type ParsedCidr = {
  /**
   * Network address of the range.
   */
  address: ParsedIpAddress;

  /**
   * Number of leading bits that must match.
   */
  prefixLength: number;
};

/**
 * Parses a CIDR range such as `203.0.113.0/24` or `2001:db8::/32`.
 *
 * A bare address is treated as a single-host range. Invalid input returns null.
 */
export function parseCidr(value: string): ParsedCidr | null {
  const parts = value.trim().split('/');
  if (parts.length > 2 || parts[0] === undefined || parts[0].length === 0) {
    return null;
  }

  const address = parseIpAddress(parts[0]);
  if (address === null) {
    return null;
  }

  if (parts[1] === undefined) {
    return { address, prefixLength: address.bits };
  }

  if (!/^\d+$/u.test(parts[1])) {
    return null;
  }

  const prefixLength = Number.parseInt(parts[1], 10);
  return prefixLength <= address.bits ? { address, prefixLength } : null;
}

/**
 * Whether an address falls inside a CIDR range of the same IP family.
 */
export function isAddressInCidr(address: ParsedIpAddress, cidr: ParsedCidr): boolean {
  if (address.version !== cidr.address.version) {
    return false;
  }

  const shift = BigInt(address.bits - cidr.prefixLength);
  return address.value >> shift === cidr.address.value >> shift;
}

/**
 * Checks a client address against a credential's CIDR allow-list.
 *
 * An empty list allows every address. Otherwise the address must parse and match at least one valid
 * entry; invalid entries never match, so a malformed allow-list fails closed.
 */
export function isAddressAllowedByCidrs(
  address: string | null,
  cidrs: ReadonlyArray<string>,
): boolean {
  if (cidrs.length === 0) {
    return true;
  }

  const parsedAddress = address === null ? null : parseIpAddress(address.trim());
  return (
    parsedAddress !== null &&
    cidrs.some((entry) => {
      const cidr = parseCidr(entry);
      return cidr !== null && isAddressInCidr(parsedAddress, cidr);
    })
  );
}

/**
 * Parses a stored CIDR allow-list JSON value strictly.
 *
 * Returns the entries of a JSON array of valid CIDR strings (an empty array means unrestricted).
 * Returns null for invalid JSON, a non-array value, or any entry that is not a string holding a
 * valid CIDR range, so callers can deny instead of silently treating a corrupt list as allow-all.
 */
export function parseCidrAllowList(value: string): Array<string> | null {
  const parsed = decodeCidrArrayJson(value);
  if (Option.isNone(parsed)) {
    return null;
  }

  const entries: Array<string> = [];
  for (const entry of parsed.value) {
    if (parseCidr(entry) === null) {
      return null;
    }

    entries.push(entry);
  }

  return entries;
}

/**
 * Checks a client address against a stored CIDR allow-list JSON value.
 *
 * Fails closed: a value that does not parse strictly via {@link parseCidrAllowList} denies every
 * address.
 */
export function isAddressAllowedByCidrJson(address: string | null, cidrsJson: string): boolean {
  const cidrs = parseCidrAllowList(cidrsJson);
  return cidrs !== null && isAddressAllowedByCidrs(address, cidrs);
}
