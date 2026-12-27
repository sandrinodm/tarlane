import type { JsonObject } from '@tarlane/npm';

import { PublicDns } from '@tarlane/net/effect';
import { makeEnvRuntimeCache } from '@tarlane/workers';
import { Layer } from 'effect';

import { OidcKeys } from '../oidc/jwt.ts';
import { UpstreamHttp } from '../upstreams/http.ts';

/**
 * Signing algorithms the OIDC verifier accepts.
 */
export type OidcTestAlgorithm = 'ES256' | 'RS256';

/**
 * Modulus size of generated RSA test keys, in bits.
 */
const RSA_MODULUS_LENGTH_BITS = 2048;

/**
 * Length of the random part of a generated workload or grant id.
 */
const RANDOM_ID_LENGTH = 21;

/**
 * Read token lifetime of a seeded workload unless the test sets one, in seconds.
 */
const DEFAULT_READ_TOKEN_TTL_SECONDS = 1800;

/**
 * Issuers under this origin are verified against the global Vercel JWKS.
 */
const VERCEL_ISSUER_PATTERN = /^https:\/\/oidc\.vercel\.com(\/|$)/;

/**
 * Test OIDC issuer with a signing key and its public JWK.
 */
export type OidcTestIssuer = {
  /**
   * Issuer URL (`iss`).
   */
  issuer: string;

  /**
   * Key id published in the JWKS and set in token headers.
   */
  kid: string;

  /**
   * Signing algorithm.
   */
  alg: OidcTestAlgorithm;

  /**
   * Private signing key.
   */
  privateKey: CryptoKey;

  /**
   * Public JWK served by the mock JWKS endpoint.
   */
  publicJwk: JsonWebKey & {
    kid: string;
    alg: OidcTestAlgorithm;
    use: string;
  };
};

/**
 * Workload row seeded directly into D1 for registry specs.
 */
export type SeedOidcWorkloadInput = {
  /**
   * Workload id; defaults to a generated `wl_` id.
   */
  id?: string;

  /**
   * Display name.
   */
  name?: string;

  /**
   * Workload provider.
   */
  provider: 'github' | 'gitlab' | 'circleci' | 'vercel';

  /**
   * Provider selectors, stored as `claims_json`.
   */
  claims: JsonObject;

  /**
   * Immutable owner id.
   */
  subjectOwnerId: string;

  /**
   * Immutable subject id.
   */
  subjectId: string;

  /**
   * OIDC audience snapshot.
   */
  audience: string;

  /**
   * Read token lifetime in seconds.
   */
  readTokenTtlSeconds?: number;

  /**
   * Whether the workload is enabled.
   */
  enabled?: boolean;

  /**
   * How the workload was created.
   */
  origin?: 'dashboard' | 'npm_trust' | 'migration';
};

/**
 * Workload grant row seeded directly into D1 for registry specs.
 */
export type SeedOidcWorkloadGrantInput = {
  /**
   * Grant id; defaults to a generated `wg_` id.
   */
  id?: string;

  /**
   * Workload holding the grant.
   */
  workloadId: string;

  /**
   * Package target, exclusive with `organizationId`.
   */
  packageName?: string;

  /**
   * Organization target, exclusive with `packageName`.
   */
  organizationId?: string;

  /**
   * `read` or `publish`; defaults to `publish`.
   */
  permission?: 'read' | 'publish';

  /**
   * Direct publish flag; defaults to true for publish grants.
   */
  allowPublish?: boolean;

  /**
   * Staged publish flag; defaults to true for publish grants.
   */
  allowStage?: boolean;

  /**
   * Dist-tag flag; defaults to false.
   */
  allowDistTag?: boolean;
};

/**
 * Type guard verifying `crypto.subtle.generateKey` returned a key pair.
 */
function isCryptoKeyPair(value: CryptoKey | CryptoKeyPair): value is CryptoKeyPair {
  return 'privateKey' in value && 'publicKey' in value;
}

/**
 * Type guard verifying `crypto.subtle.exportKey('jwk', ...)` returned a JWK object.
 */
function isJsonWebKey(value: ArrayBuffer | JsonWebKey): value is JsonWebKey {
  return typeof value === 'object' && 'kty' in value;
}

/**
 * Creates a test issuer with a fresh ES256 or RS256 key pair.
 */
export async function createOidcTestIssuer(
  issuer: string,
  alg: OidcTestAlgorithm = 'ES256',
): Promise<OidcTestIssuer> {
  const kid = `kid-${crypto.randomUUID()}`;
  const generated = await crypto.subtle.generateKey(
    alg === 'ES256'
      ? { name: 'ECDSA', namedCurve: 'P-256' }
      : {
          name: 'RSASSA-PKCS1-v1_5',
          modulusLength: RSA_MODULUS_LENGTH_BITS,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: 'SHA-256',
        },
    true,
    ['sign', 'verify'],
  );
  if (!isCryptoKeyPair(generated)) {
    throw new Error('Expected crypto.subtle.generateKey to return a CryptoKeyPair.');
  }

  const exported = await crypto.subtle.exportKey('jwk', generated.publicKey);
  if (!isJsonWebKey(exported)) {
    throw new Error('Expected crypto.subtle.exportKey("jwk") to return a JsonWebKey.');
  }

  return {
    issuer,
    kid,
    alg,
    privateKey: generated.privateKey,
    publicJwk: { ...exported, kid, alg, use: 'sig' },
  };
}

/**
 * Runtime cache builder for the shared spec `OidcKeys` service.
 */
const oidcKeysRuntimeCache = makeEnvRuntimeCache(() =>
  OidcKeys.layer.pipe(
    Layer.provide(
      UpstreamHttp.layer.pipe(Layer.provide(PublicDns.layerStatic({}, ['104.16.0.1']))),
    ),
  ),
);

/**
 * Runtime holding one `OidcKeys` service for a whole spec file, so cached provider keys are shared
 * between calls the way the env runtime shares them between requests. Specs keep their cases apart
 * with distinct cache keys. Fixed provider hosts use the trusted issuer client. The guarded
 * fallback resolves other hosts to a public address; a case may inject its own fetch.
 */
export const oidcKeysRuntime = oidcKeysRuntimeCache({});

/**
 * Signs a compact JWT with the issuer's key.
 */
export async function signOidcTestJwt(issuer: OidcTestIssuer, claims: JsonObject): Promise<string> {
  const header = base64UrlEncodeJson({ typ: 'JWT', alg: issuer.alg, kid: issuer.kid });
  const signingInput = `${header}.${base64UrlEncodeJson(claims)}`;
  const signature = await crypto.subtle.sign(
    issuer.alg === 'ES256' ? { name: 'ECDSA', hash: 'SHA-256' } : { name: 'RSASSA-PKCS1-v1_5' },
    issuer.privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

/**
 * JWKS URI Vercel tokens of every team issuer are verified against.
 */
const VERCEL_GLOBAL_JWKS_URI = 'https://oidc.vercel.com/.well-known/jwks';

/**
 * The URL string of a fetch input, whichever form the caller passed.
 */
function requestHref(url: RequestInfo | URL): string {
  if (typeof url === 'string') {
    return url;
  }

  if (url instanceof URL) {
    return url.href;
  }

  return url.url;
}

/**
 * Serves the issuer's discovery document and JWKS. Vercel issuers have no discovery: their keys are
 * served from the global JWKS.
 */
export function mockOidcFetch(
  issuer: OidcTestIssuer,
  options: { jwksUri?: string } = {},
): typeof fetch {
  return async (url: RequestInfo | URL) => {
    const href = requestHref(url);
    const jwksUri = options.jwksUri ?? `${issuer.issuer}/.well-known/jwks`;
    if (href === VERCEL_GLOBAL_JWKS_URI && VERCEL_ISSUER_PATTERN.test(issuer.issuer)) {
      return Response.json({ keys: [issuer.publicJwk] });
    }

    if (href === `${issuer.issuer}/.well-known/openid-configuration`) {
      return Response.json({ jwks_uri: jwksUri });
    }

    if (href === jwksUri) {
      return Response.json({ keys: [issuer.publicJwk] });
    }

    return new Response('not found', { status: 404 });
  };
}

/**
 * Inserts a workload row and returns its id.
 */
export async function seedOidcWorkload(
  env: { DB: D1Database },
  input: SeedOidcWorkloadInput,
): Promise<string> {
  const id = input.id ?? `wl_${randomAlphanumeric(RANDOM_ID_LENGTH)}`;
  await env.DB.prepare(
    `
      INSERT INTO workloads (
        id, name, provider, claims_json, subject_owner_id, subject_id, audience,
        read_token_ttl_seconds, enabled, origin
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
  )
    .bind(
      id,
      input.name ?? `Workload ${id}`,
      input.provider,
      JSON.stringify(input.claims),
      input.subjectOwnerId,
      input.subjectId,
      input.audience,
      input.readTokenTtlSeconds ?? DEFAULT_READ_TOKEN_TTL_SECONDS,
      input.enabled === false ? 0 : 1,
      input.origin ?? 'dashboard',
    )
    .run();
  return id;
}

/**
 * Inserts a workload grant row and returns its id.
 */
export async function seedOidcWorkloadGrant(
  env: { DB: D1Database },
  input: SeedOidcWorkloadGrantInput,
): Promise<string> {
  const id = input.id ?? `wg_${randomAlphanumeric(RANDOM_ID_LENGTH)}`;
  const permission = input.permission ?? 'publish';
  const isPublish = permission === 'publish';
  await env.DB.prepare(
    `
      INSERT INTO npm_workload_grants (
        id, workload_id, package_name, organization_id, permission, allow_publish, allow_stage, allow_dist_tag
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `,
  )
    .bind(
      id,
      input.workloadId,
      input.packageName ?? null,
      input.organizationId ?? null,
      permission,
      (input.allowPublish ?? isPublish) ? 1 : 0,
      (input.allowStage ?? isPublish) ? 1 : 0,
      (input.allowDistTag ?? false) ? 1 : 0,
    )
    .run();
  return id;
}

/**
 * Random string of ASCII letters and digits.
 */
export function randomAlphanumeric(length: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from(
    crypto.getRandomValues(new Uint8Array(length)),
    (byte) => alphabet[byte % alphabet.length],
  ).join('');
}

/**
 * Encodes a value as base64url JSON.
 */
function base64UrlEncodeJson(value: unknown): string {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));
}

/**
 * Encodes bytes as base64url without padding.
 */
function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}
