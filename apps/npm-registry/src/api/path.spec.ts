import { describe, expect, it } from 'vitest';

import { decodedRequestPath, encodeScopedPackagePath, routingTarget } from './path.ts';

describe('encodeScopedPackagePath', () => {
  it.each([
    ['/@scope/pkg', '/@scope%2Fpkg'],
    ['/%40scope/pkg', '/@scope%2Fpkg'],
    ['/%40SCOPE/pkg', '/@SCOPE%2Fpkg'],
    ['/@scope/pkg/-/pkg-1.0.0.tgz', '/@scope%2Fpkg/-/pkg-1.0.0.tgz'],
    ['/-/package/@scope/pkg/dist-tags', '/-/package/@scope%2Fpkg/dist-tags'],
    ['/-/package/%40scope/pkg/dist-tags', '/-/package/@scope%2Fpkg/dist-tags'],
    ['/-/stage/package/@scope/pkg', '/-/stage/package/@scope%2Fpkg'],
    ['/@scope%2Fpkg', '/@scope%2Fpkg'],
    ['/@scope%2fpkg/-/pkg-1.0.0.tgz', '/@scope%2fpkg/-/pkg-1.0.0.tgz'],
    ['/pkg', '/pkg'],
    ['/pkg/1.0.0', '/pkg/1.0.0'],
    ['/@scope/', '/@scope/'],
    ['/-/ping', '/-/ping'],
  ])('%s -> %s', (input, expected) => {
    expect(encodeScopedPackagePath(input)).toBe(expected);
  });
});

describe('decodedRequestPath', () => {
  it.each([
    ['http://localhost/a%20b', '/a b'],
    ['http://localhost/%40scope%2Fpkg', '/%40scope%2Fpkg'],
    ['http://localhost/%2541', '/%2541'],
    ['http://localhost/a%zz', '/a%zz'],
    ['http://localhost/a?x=%20', '/a'],
    ['http://localhost/a;b', '/a;b'],
  ])('%s -> %s', (input, expected) => {
    expect(decodedRequestPath(input)).toBe(expected);
  });
});

describe('routingTarget', () => {
  it('keeps a semicolon as a character of the path instead of ending it', () => {
    expect(routingTarget('http://localhost/-/ping;x=1').routerUrl).toBe('/-/ping%3Bx=1');
  });

  it('escapes a percent sign that does not start an escape', () => {
    expect(routingTarget('http://localhost/pkg%zz/1%').routerUrl).toBe('/pkg%25zz/1%25');
  });

  it('keeps only the first value of a repeated query key', () => {
    expect(
      routingTarget('http://localhost/-/v1/search?text=a&size=2&text=b&size=3').routerUrl,
    ).toBe('/-/v1/search?text=a&size=2');
    expect(routingTarget('http://localhost/-/ping?').routerUrl).toBe('/-/ping');
    expect(routingTarget('http://localhost/-/ping?a=1&a=2&b').routerUrl).toBe('/-/ping?a=1&b');
  });

  it('joins the scope and name of a slash-form scoped package', () => {
    expect(routingTarget('http://localhost/@scope/pkg/-/pkg-1.0.0.tgz').path).toBe(
      '/@scope%2Fpkg/-/pkg-1.0.0.tgz',
    );
  });

  it('flags an empty segment, except inside a file path', () => {
    for (const url of ['//-/ping', '/-/ping/', '/pkg//1.0.0', '/', '/pkg/']) {
      expect(routingTarget(`http://localhost${url}`).hasEmptySegment).toBe(true);
    }

    for (const url of ['/-/ping', '/pkg', '/pkg/1.0.0/files/a//b', '/pkg/1.0.0/files/a/']) {
      expect(routingTarget(`http://localhost${url}`).hasEmptySegment).toBe(false);
    }
  });
});
