import { describe, expect, it } from 'vite-plus/test';

import {
  isAddressAllowedByCidrJson,
  isAddressAllowedByCidrs,
  isPublicHostname,
  isPublicIpAddress,
  parseCidr,
  parseIpAddress,
} from './index.ts';

describe('isPublicIpAddress', () => {
  it.each(['8.8.8.8', '104.16.0.1', '2606:4700:4700::1111', '2a00:1450:4001::200e'])(
    'accepts public address %s',
    (address) => {
      const parsed = parseIpAddress(address);
      expect(parsed).not.toBeNull();
      expect(parsed && isPublicIpAddress(parsed)).toBe(true);
    },
  );

  it.each([
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.5.4',
    '192.168.1.1',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:8.8.8.8',
    '64:ff9b::a00:1',
    '64:ff9b::808:808',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'ff02::1',
    '2001:db8::1',
    '2001::1',
    '2002:a00:1::1',
  ])('rejects non-public address %s', (address) => {
    const parsed = parseIpAddress(address);
    expect(parsed).not.toBeNull();
    expect(parsed && isPublicIpAddress(parsed)).toBe(false);
  });

  it('rejects malformed addresses', () => {
    expect(parseIpAddress('256.0.0.1')).toBeNull();
    expect(parseIpAddress('1.2.3')).toBeNull();
    expect(parseIpAddress('010.0.0.1')).toBeNull();
    expect(parseIpAddress('10.0.0.00')).toBeNull();
    expect(parseIpAddress('::ffff:010.0.0.1')).toBeNull();
    expect(parseIpAddress('1::2::3')).toBeNull();
    expect(parseIpAddress('fe80::1%eth0')).toBeNull();
  });
});

describe('isPublicHostname', () => {
  it.each([
    'registry.npmjs.org',
    'npm.pkg.github.com',
    'mirror.example.com.',
    '1.example.com',
    'my_registry.example.com',
    'xn--bcher-kva.example.com',
    'registry.xn--p1ai',
    `${'a'.repeat(63)}.example.com`,
  ])('accepts %s', (hostname) => {
    expect(isPublicHostname(hostname)).toBe(true);
  });

  it.each([
    'localhost',
    'api.localhost',
    'intranet',
    'registry.local',
    'registry.internal',
    'nas.lan',
    'router.home.arpa',
    'build.corp',
    'example',
    'registry.test',
    'registry.invalid',
    '1.0.0.127.in-addr.arpa',
    '127.0.0.1',
    '8.8.8.8',
    '[::1]',
    '[2606:4700::1111]',
    '',
    '.',
    'registry..example.com',
    '127.1',
    '0x7f.0.0.1',
    'example.com.0x',
    '010.0.0.1',
    'not a host.com',
    '-registry.example.com',
    'registry-.example.com',
    `${'a'.repeat(64)}.example.com`,
    `${'a.'.repeat(125)}example.com`,
  ])('rejects %s', (hostname) => {
    expect(isPublicHostname(hostname)).toBe(false);
  });
});

describe('CIDR allow-lists', () => {
  it('allows every address when the list is empty', () => {
    expect(isAddressAllowedByCidrs(null, [])).toBe(true);
    expect(isAddressAllowedByCidrs('198.51.100.1', [])).toBe(true);
  });

  it('matches IPv4 and IPv6 ranges and single hosts', () => {
    expect(isAddressAllowedByCidrs('203.0.113.42', ['203.0.113.0/24'])).toBe(true);
    expect(isAddressAllowedByCidrs('198.51.100.42', ['203.0.113.0/24'])).toBe(false);
    expect(isAddressAllowedByCidrs('2001:db8::1', ['2001:db8::/32'])).toBe(true);
    expect(isAddressAllowedByCidrs('2001:db9::1', ['2001:db8::/32'])).toBe(false);
    expect(isAddressAllowedByCidrs('203.0.113.7', ['203.0.113.7'])).toBe(true);
    expect(isAddressAllowedByCidrs('203.0.113.7', ['0.0.0.0/0'])).toBe(true);
  });

  it('never matches across IP families', () => {
    expect(isAddressAllowedByCidrs('203.0.113.42', ['::/0'])).toBe(false);
  });

  it('fails closed for missing addresses and malformed entries', () => {
    expect(isAddressAllowedByCidrs(null, ['203.0.113.0/24'])).toBe(false);
    expect(isAddressAllowedByCidrs('not-an-ip', ['203.0.113.0/24'])).toBe(false);
    expect(
      isAddressAllowedByCidrs('203.0.113.42', ['203.0.113.0/33', 'nope', '203.0.113.0/x']),
    ).toBe(false);
    expect(parseCidr('1.2.3.4/24/1')).toBeNull();
    expect(parseCidr('010.0.0.0/8')).toBeNull();
  });

  it('denies when the stored allow-list JSON is malformed', () => {
    for (const bad of [
      'not json',
      '{}',
      '"203.0.113.0/24"',
      '[1]',
      '["203.0.113.0/24", 5]',
      '["nope"]',
      '["203.0.113.0/24","bad"]',
    ]) {
      expect(isAddressAllowedByCidrJson('203.0.113.42', bad)).toBe(false);
    }

    expect(isAddressAllowedByCidrJson('203.0.113.42', '[]')).toBe(true);
    expect(isAddressAllowedByCidrJson('203.0.113.42', '["203.0.113.0/24"]')).toBe(true);
    expect(isAddressAllowedByCidrJson('198.51.100.1', '["203.0.113.0/24"]')).toBe(false);
  });
});
