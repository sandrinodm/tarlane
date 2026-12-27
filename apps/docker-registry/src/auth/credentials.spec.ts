import { beforeAll, describe, expect, it } from 'vitest';

import { applyDockerTestMigrations, seedDockerCredential, testEnv } from '../test/docker-auth.ts';
import { runDocker } from '../test/run.ts';
import { authenticateCredential, extractBasicCredentials } from './credentials.ts';

describe('Docker credential helpers', () => {
  beforeAll(applyDockerTestMigrations);

  it('extracts Docker Basic auth username and password', () => {
    const value = btoa('ci-user:dck_secret');
    expect(extractBasicCredentials(`Basic ${value}`)).toEqual({
      username: 'ci-user',
      password: 'dck_secret',
    });
    expect(extractBasicCredentials('Bearer token')).toBeNull();
    expect(extractBasicCredentials(null)).toBeNull();
    expect(extractBasicCredentials(`Basic ${btoa('missing-separator')}`)).toBeNull();
  });

  it('authenticates active credentials by prefix and hash only', async () => {
    const credential = await seedDockerCredential('docker-auth-active');
    await expect(
      runDocker(
        testEnv,
        authenticateCredential(credential.secret, new Request('http://localhost/v2/')),
      ),
    ).resolves.toMatchObject({
      id: credential.id,
      name: 'docker-auth-active',
      kind: 'automation',
    });
    await expect(
      runDocker(
        testEnv,
        authenticateCredential(`${credential.secret}-wrong`, new Request('http://localhost/v2/')),
      ),
    ).resolves.toBeNull();
  });

  it('rejects expired, revoked, and CIDR-restricted credentials', async () => {
    const now = Math.floor(Date.now() / 1000);
    const expired = await seedDockerCredential('docker-auth-expired', { expiresAt: now - 1 });
    const revoked = await seedDockerCredential('docker-auth-revoked', { revokedAt: now });
    const cidrRestricted = await seedDockerCredential('docker-auth-cidr', {
      cidrWhitelistJson: JSON.stringify(['203.0.113.0/24']),
    });

    await expect(
      runDocker(
        testEnv,
        authenticateCredential(expired.secret, new Request('http://localhost/v2/')),
      ),
    ).resolves.toBeNull();
    await expect(
      runDocker(
        testEnv,
        authenticateCredential(revoked.secret, new Request('http://localhost/v2/')),
      ),
    ).resolves.toBeNull();
    await expect(
      runDocker(
        testEnv,
        authenticateCredential(
          cidrRestricted.secret,
          new Request('http://localhost/v2/', { headers: { 'CF-Connecting-IP': '198.51.100.7' } }),
        ),
      ),
    ).resolves.toBeNull();
    await expect(
      runDocker(
        testEnv,
        authenticateCredential(
          cidrRestricted.secret,
          new Request('http://localhost/v2/', { headers: { 'CF-Connecting-IP': '203.0.113.7' } }),
        ),
      ),
    ).resolves.toMatchObject({ id: cidrRestricted.id });
  });

  it('matches IPv6 CIDR-restricted credentials', async () => {
    const cidrRestricted = await seedDockerCredential('docker-auth-cidr-ipv6', {
      cidrWhitelistJson: JSON.stringify(['2001:db8::/32']),
    });
    await expect(
      runDocker(
        testEnv,
        authenticateCredential(
          cidrRestricted.secret,
          new Request('http://localhost/v2/', { headers: { 'CF-Connecting-IP': '2001:db9::1' } }),
        ),
      ),
    ).resolves.toBeNull();
    await expect(
      runDocker(
        testEnv,
        authenticateCredential(
          cidrRestricted.secret,
          new Request('http://localhost/v2/', {
            headers: { 'CF-Connecting-IP': '2001:db8:1234::7' },
          }),
        ),
      ),
    ).resolves.toMatchObject({ id: cidrRestricted.id });
  });
});
