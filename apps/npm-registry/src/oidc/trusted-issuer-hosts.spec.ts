import type { WorkloadProviderId } from '@tarlane/trusted-publishing';

import {
  detectWorkloadProviderByIssuer,
  workloadProviderAdapters,
} from '@tarlane/trusted-publishing';
import { describe, expect, it } from 'vitest';

import { TRUSTED_ISSUER_HOSTS, trustedIssuerHost } from './jwt.ts';

/**
 * Issuers each adapter is known to accept. A new adapter fails the key check below until its
 * issuers, and its one fixed host, are listed here.
 */
const ACCEPTED_ISSUERS = {
  github: ['https://token.actions.githubusercontent.com'],
  gitlab: ['https://gitlab.com'],
  circleci: ['https://oidc.circleci.com/org/12345678-1234-1234-1234-123456789abc'],
  vercel: ['https://oidc.vercel.com', 'https://oidc.vercel.com/team-name'],
} satisfies Record<WorkloadProviderId, ReadonlyArray<string>>;

/**
 * Hosts an issuer path is moved onto to prove the adapter host is fixed: an attacker host,
 * look-alike and suffix hosts, a self-hosted GitLab, a non-default port and an uppercase spelling.
 */
function otherHosts(host: string): Array<string> {
  return [
    'issuer.example.test',
    'gitlab.example.com',
    `${host}.evil.example`,
    `evil-${host}`,
    `sub.${host}`,
    `${host}:8443`,
    host.toUpperCase(),
  ];
}

/**
 * Replaces the host of an issuer URL as plain text, so no normalization hides a change.
 */
function withHost(issuer: string, host: string): string {
  const url = new URL(issuer);
  return `https://${host}${url.pathname === '/' ? '' : url.pathname}`;
}

describe('trusted issuer hosts', () => {
  it('lists exactly one host per provider adapter', () => {
    const adapterIds = workloadProviderAdapters.map((adapter) => adapter.id).toSorted();
    expect(Object.keys(TRUSTED_ISSUER_HOSTS).toSorted()).toEqual(adapterIds);
    expect(Object.keys(ACCEPTED_ISSUERS).toSorted()).toEqual(adapterIds);
  });

  it('equals the set of hosts the adapters accept', () => {
    const acceptedHosts = new Set<string>();
    for (const adapter of workloadProviderAdapters) {
      for (const issuer of ACCEPTED_ISSUERS[adapter.id]) {
        expect(adapter.matchesIssuer(issuer)).toBe(true);
        expect(detectWorkloadProviderByIssuer(issuer)?.id).toBe(adapter.id);
        expect(trustedIssuerHost(issuer)).toBe(TRUSTED_ISSUER_HOSTS[adapter.id]);
        acceptedHosts.add(new URL(issuer).host);
      }
    }

    expect([...acceptedHosts].toSorted()).toEqual(Object.values(TRUSTED_ISSUER_HOSTS).toSorted());
  });

  it('keeps every adapter issuer host fixed, not configurable', () => {
    const trustedHosts = Object.values(TRUSTED_ISSUER_HOSTS);
    for (const adapter of workloadProviderAdapters) {
      const ownHost = TRUSTED_ISSUER_HOSTS[adapter.id];
      for (const issuer of ACCEPTED_ISSUERS[adapter.id]) {
        for (const host of otherHosts(ownHost)) {
          const moved = withHost(issuer, host);
          expect(adapter.matchesIssuer(moved), `${adapter.id} accepts ${moved}`).toBe(false);
          expect(trustedIssuerHost(moved), `${moved} skips the guard`).toBeNull();
        }

        for (const host of trustedHosts.filter((other) => other !== ownHost)) {
          const moved = withHost(issuer, host);
          expect(adapter.matchesIssuer(moved), `${adapter.id} accepts ${moved}`).toBe(false);
        }
      }
    }
  });

  it('gives no trusted host to an issuer no adapter recognizes', () => {
    for (const issuer of [
      'https://issuer.example.test',
      'https://gitlab.example.com',
      'https://token.actions.githubusercontent.com/extra',
      'http://gitlab.com',
      'https://oidc.circleci.com/org/not-a-uuid',
    ]) {
      expect(trustedIssuerHost(issuer)).toBeNull();
    }
  });
});
