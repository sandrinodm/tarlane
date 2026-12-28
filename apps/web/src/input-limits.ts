/**
 * Shared length caps for free-text dashboard input, enforced by server validators and mirrored by
 * form inputs.
 */
export const INPUT_LIMITS = {
  /**
   * Longest token or credential name.
   */
  name: 80,

  /**
   * Longest token or credential description.
   */
  tokenDescription: 200,

  /**
   * Longest user or organization display name.
   */
  displayName: 120,

  /**
   * Longest organization description.
   */
  description: 500,

  /**
   * Longest package, scope, or repository target string.
   */
  target: 214,

  /**
   * Longest trusted publisher OIDC audience.
   */
  audience: 200,

  /**
   * Longest trusted publisher claims JSON document.
   */
  claimsJson: 4000,
} as const;

/**
 * Builds a clear over-length validation message for a named field.
 */
export function maxLengthMessage(label: string, limit: number): string {
  return `${label} must be at most ${limit} characters.`;
}
