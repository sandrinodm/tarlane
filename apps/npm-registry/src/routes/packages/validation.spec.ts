import { applyD1Migrations } from 'cloudflare:test';
import { Schema } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';

import { testEnv } from '../../test/env.ts';
import { headers, publishDocument, put, seedToken } from '../../test/npm-fixtures.ts';
import { fetchWithRegistryAuthDisabled } from '../../test/registry-auth.ts';

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

/**
 * Posts a raw JSON body as an administrator and returns status and JSON body.
 */
async function post(token: string, path: string, body: string) {
  const response = await fetchWithRegistryAuthDisabled(testEnv, path, {
    method: 'POST',
    headers: headers(token),
    body,
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === '' ? {} : Schema.decodeSync(Schema.fromJsonString(Schema.JsonObject))(text),
  };
}

describe('package access request validation', () => {
  const accessMessage =
    'package access must set access to public, private, or restricted, or set the mfa policy';

  it.each([
    '{}',
    '[]',
    'null',
    '"public"',
    '42',
    '{"access":"weird"}',
    '{"access":5}',
    '{"access":null}',
    '{"publish_requires_tfa":"yes"}',
    '{"publish_requires_tfa":1}',
    '{"automation_token_overrides_tfa":"true"}',
    '{"unrelated":true}',
  ])('rejects %s with the npm message', async (body) => {
    const admin = await seedToken('access-validation-invalid');
    const packageName = `access-invalid-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));

    const response = await post(admin, `/-/package/${packageName}/access`, body);
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      error: accessMessage,
      reason: accessMessage,
      type: 'publish_invalid',
      statusCode: 400,
      code: 'E_PUBLISH_INVALID',
    });
  });

  it.each([
    '{"access":"public"}',
    '{"access":"private"}',
    '{"access":"restricted"}',
    '{"access":"private","unknown":1}',
    '{"publish_requires_tfa":true}',
    '{"publish_requires_tfa":false,"automation_token_overrides_tfa":true}',
  ])('accepts %s', async (body) => {
    const admin = await seedToken('access-validation-valid');
    const packageName = `access-valid-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));

    const response = await post(admin, `/-/package/${packageName}/access`, body);
    expect(response.status).toBe(200);
  });
});

const baseHookPayload = {
  type: 'package',
  name: 'x',
  endpoint: 'https://hooks.tarlane-test.com/a',
  secret: 's',
};

describe('hook request validation', () => {
  const needsFields = 'hook needs type, name, endpoint, and secret';

  it.each([
    ['not json object', 'null'],
    ['array', '[]'],
    ['string', '"hook"'],
    ['missing type', JSON.stringify({ ...baseHookPayload, type: undefined })],
    ['unknown type', JSON.stringify({ ...baseHookPayload, type: 'team' })],
    ['numeric type', JSON.stringify({ ...baseHookPayload, type: 1 })],
    ['missing name', JSON.stringify({ ...baseHookPayload, name: undefined })],
    ['empty name', JSON.stringify({ ...baseHookPayload, name: '' })],
    ['numeric name', JSON.stringify({ ...baseHookPayload, name: 5 })],
    ['missing endpoint', JSON.stringify({ ...baseHookPayload, endpoint: undefined })],
    ['numeric endpoint', JSON.stringify({ ...baseHookPayload, endpoint: 5 })],
    ['missing secret', JSON.stringify({ ...baseHookPayload, secret: undefined })],
    ['empty secret', JSON.stringify({ ...baseHookPayload, secret: '' })],
    ['numeric secret', JSON.stringify({ ...baseHookPayload, secret: 5 })],
  ])('rejects %s with the field message', async (_name, body) => {
    const admin = await seedToken('hook-validation-invalid');
    const response = await post(admin, '/-/npm/v1/hooks/hook', body);
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      error: needsFields,
      type: 'invalid_request',
      statusCode: 400,
      code: 'E_HOOK_INVALID',
    });
  });

  it('refuses owner hooks and non-https endpoints with their own messages', async () => {
    const admin = await seedToken('hook-validation-messages');
    const owner = await post(
      admin,
      '/-/npm/v1/hooks/hook',
      JSON.stringify({ ...baseHookPayload, type: 'owner' }),
    );
    const insecure = await post(
      admin,
      '/-/npm/v1/hooks/hook',
      JSON.stringify({ ...baseHookPayload, endpoint: 'http://hooks.tarlane-test.com/a' }),
    );

    expect(owner.body).toMatchObject({
      reason: 'owner hooks are not supported; hook a package or a scope instead',
      code: 'E_HOOK_INVALID',
    });
    expect(insecure.body).toMatchObject({
      reason: 'hook endpoint must be a public https URL without credentials',
      code: 'E_HOOK_INVALID',
    });
  });

  it('ignores unknown keys', async () => {
    const admin = await seedToken('hook-validation-extra');
    const packageName = `hook-extra-${crypto.randomUUID()}`;
    await put(admin, packageName, publishDocument(packageName, '1.0.0'));

    const response = await post(
      admin,
      '/-/npm/v1/hooks/hook',
      JSON.stringify({ ...baseHookPayload, name: packageName, unknown: true }),
    );
    expect(response.status).toBe(200);
  });
});
