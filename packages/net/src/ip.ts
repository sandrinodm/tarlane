/**
 * Parsed IPv4 or IPv6 address represented as an integer.
 */
export type ParsedIpAddress = {
  /**
   * IP address family.
   */
  version: 4 | 6;

  /**
   * Numeric address value used for range comparison.
   */
  value: bigint;

  /**
   * Number of address bits for the family.
   */
  bits: 32 | 128;
};

/**
 * Address range written as a network address and prefix length.
 */
type AddressRange = readonly [network: string, prefixLength: number];

/**
 * Number of dotted-decimal octets in an IPv4 address.
 */
const IPV4_OCTET_COUNT = 4;

/**
 * Largest value a single IPv4 octet can hold.
 */
const MAX_IPV4_OCTET = 255;

/**
 * Number of 16-bit groups (hextets) in a fully written IPv6 address.
 */
const IPV6_HEXTET_COUNT = 8;

/**
 * IPv4 ranges that are private, shared, loopback, link-local, documentation, benchmarking,
 * multicast, or otherwise reserved and must never be reached as a public upstream.
 */
const nonPublicIpv4Ranges: ReadonlyArray<AddressRange> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

/**
 * IPv6 global unicast space; every address outside it (loopback, link-local, unique local,
 * multicast, IPv4-mapped, NAT64, discard) is treated as non-public.
 */
const globalUnicastIpv6Range: AddressRange = ['2000::', 3];

/**
 * Reserved ranges carved out of IPv6 global unicast space: IETF protocol assignments (including
 * Teredo and benchmarking), documentation, and 6to4 relays.
 */
const nonPublicGlobalIpv6Ranges: ReadonlyArray<AddressRange> = [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
];

/**
 * Parses an IPv4 or IPv6 address string, returning null for anything else.
 */
export function parseIpAddress(value: string): ParsedIpAddress | null {
  const unbracketed = value.replace(/^\[(.*)\]$/u, '$1');
  return unbracketed.includes(':') ? parseIpv6Address(unbracketed) : parseIpv4Address(unbracketed);
}

/**
 * Whether an address is publicly routable rather than private, local, or reserved.
 */
export function isPublicIpAddress(address: ParsedIpAddress): boolean {
  if (address.version === 4) {
    return !nonPublicIpv4Ranges.some((range) => ipAddressInRange(address, range));
  }

  return (
    ipAddressInRange(address, globalUnicastIpv6Range) &&
    !nonPublicGlobalIpv6Ranges.some((range) => ipAddressInRange(address, range))
  );
}

/**
 * Whether an address falls inside a network range of the same family.
 */
function ipAddressInRange(
  address: ParsedIpAddress,
  [network, prefixLength]: AddressRange,
): boolean {
  const parsedNetwork = parseIpAddress(network);
  if (parsedNetwork === null || parsedNetwork.version !== address.version) {
    return false;
  }

  const shift = BigInt(address.bits - prefixLength);
  return address.value >> shift === parsedNetwork.value >> shift;
}

/**
 * Parses a dotted IPv4 address.
 */
function parseIpv4Address(value: string): ParsedIpAddress | null {
  const octets = value.split('.');
  if (octets.length !== IPV4_OCTET_COUNT) {
    return null;
  }

  let numeric = 0n;
  for (const part of octets) {
    // A leading zero is refused: some parsers read `010` as octal 8, others as 10.
    if (!/^(?:0|[1-9]\d{0,2})$/u.test(part)) {
      return null;
    }

    const octet = Number.parseInt(part, 10);
    if (octet > MAX_IPV4_OCTET) {
      return null;
    }

    numeric = (numeric << 8n) + BigInt(octet);
  }

  return { version: 4, value: numeric, bits: 32 };
}

/**
 * Parses an IPv6 address, including compressed and IPv4-tail forms.
 */
function parseIpv6Address(value: string): ParsedIpAddress | null {
  if (value.includes('%')) {
    return null;
  }

  const compressedParts = value.toLowerCase().split('::');
  if (compressedParts.length > 2) {
    return null;
  }

  const hasCompression = compressedParts.length === 2;
  const left = parseIpv6HextetList(compressedParts[0] ?? '', !hasCompression);
  const right = parseIpv6HextetList(compressedParts[1] ?? '', true);
  if (left === null || right === null) {
    return null;
  }

  const missingHextets = IPV6_HEXTET_COUNT - left.length - right.length;
  if ((!hasCompression && missingHextets !== 0) || (hasCompression && missingHextets < 1)) {
    return null;
  }

  let numeric = 0n;
  for (const hextet of [...left, ...Array.from({ length: missingHextets }, () => 0), ...right]) {
    numeric = (numeric << 16n) + BigInt(hextet);
  }

  return { version: 6, value: numeric, bits: 128 };
}

/**
 * Parses one side of an IPv6 address into hextets.
 */
function parseIpv6HextetList(value: string, allowIpv4Tail: boolean): Array<number> | null {
  if (value.length === 0) {
    return [];
  }

  const parts = value.split(':');
  const hextets: Array<number> = [];
  for (const [index, part] of parts.entries()) {
    if (part.includes('.')) {
      const ipv4 = allowIpv4Tail && index === parts.length - 1 ? parseIpv4Address(part) : null;
      if (ipv4 === null) {
        return null;
      }

      hextets.push(Number((ipv4.value >> 16n) & 0xff_ffn), Number(ipv4.value & 0xff_ffn));
      continue;
    }

    if (!/^[0-9a-f]{1,4}$/u.test(part)) {
      return null;
    }

    hextets.push(Number.parseInt(part, 16));
  }

  return hextets;
}
