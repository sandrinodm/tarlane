/**
 * The deployment validator and dashboard must accept and normalize the same issuer URLs.
 */
export const issuerCases: Array<[string, string | null, string | null]> = [
  // input, Okta issuer, Auth0 issuer (null: rejected)
  ['example.okta.com', 'https://example.okta.com', 'https://example.okta.com/'],
  ['https://example.okta.com/', 'https://example.okta.com', 'https://example.okta.com/'],
  ['  https://Example.okta.com  ', 'https://example.okta.com', 'https://example.okta.com/'],
  [
    'https://example.okta.com/oauth2/aus1/',
    'https://example.okta.com/oauth2/aus1',
    'https://example.okta.com/oauth2/aus1/',
  ],
  ['https://login.example.com//', 'https://login.example.com', 'https://login.example.com/'],
  ['http://example.okta.com', null, null],
  ['ftp://tenant.auth0.com', null, null],
  ['https://example.okta.com?tenant=1', null, null],
  ['https://example.okta.com/?', null, null],
  ['https://example.okta.com/oauth2/aus1?x=1', null, null],
  ['https://example.okta.com/#fragment', null, null],
  ['https://example.okta.com#', null, null],
  ['https://user@example.okta.com', null, null],
  ['https://user:password@example.okta.com', null, null],
  ['example.okta.com?x=1', null, null],
  [
    'https://example.okta.com:443/oauth2/aus1',
    'https://example.okta.com/oauth2/aus1',
    'https://example.okta.com/oauth2/aus1/',
  ],
  ['https://example.okta.com:8443', null, null],
  ['tenant.auth0.com:8443', null, null],
];
