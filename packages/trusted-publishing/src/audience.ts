/**
 * Checks whether a verified token audience contains the expected audience, with the same semantics
 * as the registry's JWT verification: a string must equal it, an array must contain it and hold
 * only non-empty strings.
 */
function audienceContains(audience: string | Array<string>, expectedAudience: string): boolean {
  if (expectedAudience.length === 0) {
    return false;
  }

  if (typeof audience === 'string') {
    return audience === expectedAudience;
  }

  return (
    Array.isArray(audience) &&
    audience.every((value) => typeof value === 'string' && value.length > 0) &&
    audience.includes(expectedAudience)
  );
}

/**
 * Checks an optional stored audience snapshot against a verified token audience. Workloads without
 * a snapshot leave the audience check to JWT verification.
 */
export function optionalAudienceMatches(
  audience: string | Array<string>,
  expectedAudience: string | undefined,
): boolean {
  return expectedAudience === undefined || audienceContains(audience, expectedAudience);
}
