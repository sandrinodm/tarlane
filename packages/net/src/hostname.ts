import { parseIpAddress } from './ip.ts';

/**
 * Domain suffixes that only resolve on local or private networks, or are reserved and never public:
 * RFC 6761 (localhost, test, invalid, example), RFC 6762 (local), RFC 8375 (home.arpa), the
 * ICANN-reserved private TLD (internal), reverse-lookup zones (arpa), and widespread
 * private-network conventions (lan, home, corp, intranet, private).
 */
const nonPublicDomainSuffixes = [
  'arpa',
  'corp',
  'example',
  'home',
  'internal',
  'intranet',
  'invalid',
  'lan',
  'local',
  'localhost',
  'private',
  'test',
] as const;

/**
 * Longest hostname DNS can carry, without the trailing dot.
 */
const MAX_HOSTNAME_LENGTH = 253;

/**
 * One DNS label: 1 to 63 letters, digits, hyphens or underscores, with no hyphen at either end.
 * Underscores are not valid in host names but do occur in public DNS names.
 */
const DNS_LABEL_PATTERN = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/u;

/**
 * A final label that makes URL parsers read the whole name as an IPv4 address, such as `127.1` or
 * `0x7f.0.0.1`.
 */
const NUMERIC_LABEL_PATTERN = /^(?:\d+|0x[0-9a-f]*)$/u;

/**
 * Whether a URL hostname is a public DNS name.
 *
 * IP literals are always rejected so upstreams are named hosts, single-label names are rejected
 * because they resolve through local search domains, and reserved or private suffixes are rejected.
 * Internationalized names must be in the punycode form that `URL.hostname` returns. This is a
 * syntactic check; use the DNS guard before connecting.
 */
export function isPublicHostname(hostname: string): boolean {
  const normalized = hostname
    .replace(/^\[(.*)\]$/u, '$1')
    .replace(/\.$/u, '')
    .toLowerCase();
  if (normalized.length > MAX_HOSTNAME_LENGTH || parseIpAddress(normalized) !== null) {
    return false;
  }

  const labels = normalized.split('.');
  if (
    labels.length < 2 ||
    !labels.every((label) => DNS_LABEL_PATTERN.test(label)) ||
    NUMERIC_LABEL_PATTERN.test(labels.at(-1) ?? '')
  ) {
    return false;
  }

  return !nonPublicDomainSuffixes.some(
    (suffix) => normalized === suffix || normalized.endsWith(`.${suffix}`),
  );
}
