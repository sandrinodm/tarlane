import { hashTokenSecret, maskTokenSecret, tokenPrefixForSecret } from '@tarlane/credentials';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';

import type { Env } from '../env.ts';

import { fetchApi } from './fetch-api.ts';

/**
 * Seeded registry token identity for route tests.
 */
export type SeededRegistryToken = {
  /**
   * Database token row id.
   */
  id: string;

  /**
   * Raw token secret used in Authorization headers.
   */
  secret: string;
};

/**
 * Seeds a dashboard user row that can own registry tokens in tests.
 */
export async function seedRegistryTokenOwner(
  env: { DB: D1Database },
  tokenId: string,
  role: 'admin' | 'member' = 'admin',
): Promise<string> {
  const ownerUserId = `user-${tokenId}`;
  await env.DB.prepare('INSERT INTO users (id, email, role) VALUES (?, ?, ?)')
    .bind(ownerUserId, `${ownerUserId}@example.com`, role)
    .run();

  return ownerUserId;
}

/**
 * Seeds a valid registry token for app-level auth mode route tests.
 */
export async function seedRegistryAuthToken(env: Env, name: string): Promise<SeededRegistryToken> {
  const id = crypto.randomUUID();
  const secret = `fnt_${id.replaceAll('-', '')}`;
  const tokenId = `token-${id}`;
  const ownerUserId = await seedRegistryTokenOwner(env, tokenId);
  await env.DB.prepare(
    `
      INSERT INTO npm_tokens (id, name, token_prefix, token_hash, token_mask, owner_user_id, kind, can_publish)
      VALUES (?, ?, ?, ?, ?, ?, 'admin', 1)
    `,
  )
    .bind(
      tokenId,
      name,
      tokenPrefixForSecret(secret),
      await hashTokenSecret(secret),
      maskTokenSecret(secret),
      ownerUserId,
    )
    .run();

  return { id: tokenId, secret };
}

/**
 * Bearer authorization header object returned by {@link registryAuthHeaders}.
 */
export type RegistryAuthHeaders = {
  /**
   * Bearer token authorization header value.
   */
  Authorization: string;
};

/**
 * Builds a bearer-token header for route tests.
 */
export function registryAuthHeaders(token: string | SeededRegistryToken): RegistryAuthHeaders {
  return {
    Authorization: `Bearer ${typeof token === 'string' ? token : token.secret}`,
  };
}

/**
 * Fetches the Worker app with registry-wide auth mode enabled.
 */
export function fetchWithRegistryAuthRequired(
  env: Env,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  return fetchApi(
    { ...env, REGISTRY_REQUIRE_AUTH: 'true' },
    new Request(`http://localhost${path}`, init),
  );
}

/**
 * Fetches the Worker app with registry-wide auth mode disabled.
 */
export function fetchWithRegistryAuthDisabled(
  env: Env,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  return fetchApi(
    { ...env, REGISTRY_REQUIRE_AUTH: 'false' },
    new Request(`http://localhost${path}`, init),
  );
}

/**
 * Fetches the Worker app with a real execution context and waits for all of its background work,
 * including hook dispatch after writes. Use it when a request starts work, such as a verified cache
 * fill, that would otherwise outlive the test and run against restored globals.
 */
export async function fetchApp(env: Env, request: Request): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await fetchApi(env, request, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
