/**
 * Digest algorithms accepted for committed content, with their hex length.
 *
 * The OCI distribution spec requires sha256 and allows sha512.
 */
const digestHexLengths = {
  /**
   * SHA-256 digests have 64 hex characters.
   */
  sha256: 64,

  /**
   * SHA-512 digests have 128 hex characters.
   */
  sha512: 128,
} as const;

/**
 * Digest algorithm accepted by the registry.
 */
export type DigestAlgorithm = keyof typeof digestHexLengths;

/**
 * Matches a canonical digest: a supported algorithm, a colon, then lowercase hex. The algorithm and
 * the hex are captured separately.
 */
const digestPattern = /^(sha256|sha512):([0-9a-f]+)$/;

/**
 * Parsed canonical digest.
 */
export type ParsedDigest = {
  /**
   * Hash algorithm of the digest.
   */
  algorithm: DigestAlgorithm;

  /**
   * Lowercase hex of the digest, without the algorithm prefix.
   */
  hex: string;

  /**
   * The digest as it was given, `algorithm:hex`.
   */
  value: string;
};

/**
 * Checks whether a value names a supported digest algorithm.
 */
export function isDigestAlgorithm(value: string): value is DigestAlgorithm {
  return Object.hasOwn(digestHexLengths, value);
}

/**
 * Returns the Web Crypto algorithm name for a digest algorithm.
 */
export function webCryptoDigestName(algorithm: DigestAlgorithm): 'SHA-256' | 'SHA-512' {
  return algorithm === 'sha512' ? 'SHA-512' : 'SHA-256';
}

/**
 * Parses and validates Docker/OCI digests accepted for committed content.
 */
export function parseDigest(value: string): ParsedDigest | null {
  const match = digestPattern.exec(value);
  const algorithm = match?.[1];
  const hex = match?.[2];
  if (algorithm === undefined || hex === undefined || !isDigestAlgorithm(algorithm)) {
    return null;
  }

  if (hex.length !== digestHexLengths[algorithm]) {
    return null;
  }

  return {
    algorithm,
    hex,
    value,
  };
}
