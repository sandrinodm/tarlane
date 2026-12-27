import { isJsonRecord, parseJsonValue } from '../runtime/json.ts';

/**
 * Reason returned when the bundle's in-toto statement is missing or malformed.
 */
const INVALID_STATEMENT_REASON = 'sigstore bundle statement is invalid';

/**
 * Facts the publish document must agree with for a provenance bundle.
 */
export type ProvenanceSubject = {
  /**
   * Package name being published.
   */
  name: string;

  /**
   * Version being published.
   */
  version: string;

  /**
   * Hex SHA-512 of the tarball bytes.
   */
  sha512Hex: string;
};

/**
 * Result of checking a Sigstore bundle against the publish.
 */
export type ProvenanceCheck = { ok: true; predicateType: string } | { ok: false; reason: string };

/**
 * Checks that a Sigstore provenance bundle describes the tarball being published.
 *
 * The bundle must hold a DSSE envelope with an in-toto statement whose subject is
 * `pkg:npm/<name>@<version>` with the tarball's SHA-512 digest. This blocks attaching a bundle
 * produced for another package, version, or build. It does not verify the Fulcio certificate chain,
 * signatures, or Rekor entry. Local manifests omit `dist.attestations`, so `npm audit signatures`
 * does not verify provenance for locally published versions either.
 */
export function checkProvenanceBundle(
  bytes: Uint8Array,
  subject: ProvenanceSubject,
): ProvenanceCheck {
  const bundle = parseJsonValue(new TextDecoder().decode(bytes));
  const envelope = isJsonRecord(bundle) ? bundle.dsseEnvelope : undefined;
  if (!isJsonRecord(envelope)) {
    return { ok: false, reason: 'sigstore bundle must contain a DSSE envelope' };
  }

  const { payload, payloadType, signatures } = envelope;
  if (payloadType !== 'application/vnd.in-toto+json' || typeof payload !== 'string') {
    return { ok: false, reason: 'sigstore bundle must carry an in-toto statement' };
  }

  if (!Array.isArray(signatures) || signatures.length === 0) {
    return { ok: false, reason: 'sigstore bundle is not signed' };
  }

  const statement = parseJsonValue(decodeBase64(payload));
  if (!isJsonRecord(statement)) {
    return { ok: false, reason: INVALID_STATEMENT_REASON };
  }

  const { subject: subjects, predicateType } = statement;
  if (typeof predicateType !== 'string' || !Array.isArray(subjects)) {
    return { ok: false, reason: INVALID_STATEMENT_REASON };
  }

  const expectedName = `pkg:npm/${subject.name}@${subject.version}`;
  const matches = subjects.some((entry) => {
    if (!isJsonRecord(entry)) {
      return false;
    }

    const { name, digest } = entry;
    return (
      typeof name === 'string' &&
      safeDecode(name) === expectedName &&
      isJsonRecord(digest) &&
      digest.sha512 === subject.sha512Hex
    );
  });
  return matches
    ? { ok: true, predicateType }
    : { ok: false, reason: 'sigstore bundle subject does not match the published tarball' };
}

/**
 * Decodes base64 text, returning null when it is malformed.
 */
function decodeBase64(value: string): string | null {
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(value), (char) => char.charCodeAt(0)));
  } catch {
    return null;
  }
}

/**
 * Percent-decodes a purl, returning the input when it is malformed.
 */
function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
