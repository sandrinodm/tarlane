import { describe, expect, it } from '@effect/vitest';
import { IncomingRequest } from '@tarlane/workers';
import { Effect, Schema } from 'effect';

import { parsePositiveInteger } from '../runtime/config.ts';
import { RegistryError } from '../runtime/errors.ts';
import { contentLengthExceeds, readJsonBody, readJsonBodyAs } from './body.ts';

const invalid = { error: 'bad_request', code: 'E_BAD_BODY' };

/**
 * Runs `readJsonBody` against a request and returns its failure when it fails.
 */
function readFailure(request: Request, maxBytes: number) {
  return Effect.flip(readJsonBody(maxBytes, invalid)).pipe(
    Effect.provideService(IncomingRequest, request),
  );
}

/**
 * Runs `readJsonBody` against a request and returns the parsed value.
 */
function readValue(request: Request, maxBytes: number) {
  return readJsonBody(maxBytes, invalid).pipe(Effect.provideService(IncomingRequest, request));
}

/**
 * Gzips text with the platform compression stream.
 */
function gzip(text: string) {
  return Effect.promise(() =>
    new Response(
      new Blob([text]).stream().pipeThrough(new CompressionStream('gzip')),
    ).arrayBuffer(),
  );
}

describe('body limit helpers', () => {
  it('detects oversized content length before reading the body', () => {
    const request = new Request('https://registry.test/pkg', {
      method: 'PUT',
      headers: { 'Content-Length': '11' },
      body: 'hello',
    });
    expect(contentLengthExceeds(request, 10)).toBe(true);
  });

  it('parses positive integer bindings with fallback', () => {
    expect(parsePositiveInteger('15', 10)).toBe(15);
    expect(parsePositiveInteger('0', 10)).toBe(10);
    expect(parsePositiveInteger('bad', 10)).toBe(10);
  });
});

describe('readJsonBody', () => {
  it.effect('parses valid JSON under the limit', () =>
    Effect.gen(function* () {
      const value = yield* readValue(
        new Request('https://registry.test/pkg', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: '{"ok":true}',
        }),
        100,
      );
      expect(value).toEqual({ ok: true });
    }),
  );

  it.effect('fails invalid JSON with the caller error family', () =>
    Effect.gen(function* () {
      const error = yield* readFailure(
        new Request('https://registry.test/pkg', { method: 'PUT', body: '{' }),
        100,
      );
      expect(error).toBeInstanceOf(RegistryError);
      expect(error).toMatchObject({
        status: 400,
        error: 'bad_request',
        reason: 'request body must be valid JSON',
        code: 'E_BAD_BODY',
      });
    }),
  );

  it.effect('fails streamed text once it exceeds the limit with the shared 413', () =>
    Effect.gen(function* () {
      const error = yield* readFailure(
        new Request('https://registry.test/pkg', { method: 'PUT', body: '12345678901' }),
        10,
      );
      expect(error).toMatchObject({
        status: 413,
        error: 'payload_too_large',
        reason: 'request body exceeds configured limit',
        code: 'E_PAYLOAD_TOO_LARGE',
      });
    }),
  );

  it.effect('rejects oversized JSON by Content-Length without reading it', () =>
    Effect.gen(function* () {
      const error = yield* readFailure(
        new Request('https://registry.test/pkg', {
          method: 'PUT',
          body: '{"a":1}',
          headers: { 'Content-Length': '1000' },
        }),
        10,
      );
      expect(error).toMatchObject({ status: 413, code: 'E_PAYLOAD_TOO_LARGE' });
    }),
  );

  it.effect('decodes a gzip body', () =>
    Effect.gen(function* () {
      const value = yield* readValue(
        new Request('https://registry.test/pkg', {
          method: 'POST',
          body: yield* gzip('{"a":1}'),
          headers: { 'Content-Encoding': 'gzip' },
        }),
        100,
      );
      expect(value).toEqual({ a: 1 });
    }),
  );

  it.effect('applies the limit to decompressed gzip bytes', () =>
    Effect.gen(function* () {
      const compressed = yield* gzip(`{"a":"${'x'.repeat(100_000)}"}`);
      expect(compressed.byteLength).toBeLessThan(1000);

      const error = yield* readFailure(
        new Request('https://registry.test/pkg', {
          method: 'POST',
          body: compressed,
          headers: { 'Content-Encoding': 'gzip' },
        }),
        10_000,
      );
      expect(error).toMatchObject({ status: 413, code: 'E_PAYLOAD_TOO_LARGE' });
    }),
  );

  it.effect('fails an undecodable gzip body with the 400 decode error', () =>
    Effect.gen(function* () {
      const error = yield* readFailure(
        new Request('https://registry.test/pkg', {
          method: 'POST',
          body: 'not gzip at all',
          headers: { 'Content-Encoding': 'gzip' },
        }),
        1000,
      );
      expect(error).toMatchObject({
        status: 400,
        error: 'bad_request',
        reason: 'request body could not be decoded',
        code: 'E_BAD_BODY',
      });
    }),
  );
});

describe('readJsonBodyAs', () => {
  const Named = Schema.Struct({ name: Schema.NonEmptyString });
  const read = (request: Request, maxBytes = 1024) =>
    readJsonBodyAs(Named, maxBytes, invalid, 'body needs a name').pipe(
      Effect.provideService(IncomingRequest, request),
    );
  const failure = (request: Request, maxBytes = 1024) =>
    Effect.flip(readJsonBodyAs(Named, maxBytes, invalid, 'body needs a name')).pipe(
      Effect.provideService(IncomingRequest, request),
    );

  it.effect('returns the decoded body', () =>
    Effect.gen(function* () {
      expect(
        yield* read(
          new Request('https://registry.test/x', {
            method: 'POST',
            body: '{"name":"a","extra":1}',
          }),
        ),
      ).toEqual({ name: 'a' });
    }),
  );

  it.effect('fails with the caller envelope when the body does not fit the schema', () =>
    Effect.gen(function* () {
      const error = yield* failure(
        new Request('https://registry.test/x', { method: 'POST', body: '{"name":""}' }),
      );
      expect(error).toMatchObject({
        status: 400,
        error: 'bad_request',
        reason: 'body needs a name',
        code: 'E_BAD_BODY',
      });
    }),
  );

  it.effect('keeps the size and syntax failures of readJsonBody', () =>
    Effect.gen(function* () {
      const tooLarge = yield* failure(
        new Request('https://registry.test/x', { method: 'POST', body: '{"name":"abcdef"}' }),
        5,
      );
      const broken = yield* failure(
        new Request('https://registry.test/x', { method: 'POST', body: '{' }),
      );

      expect(tooLarge).toMatchObject({ status: 413 });
      expect(broken).toMatchObject({ status: 400, reason: 'request body must be valid JSON' });
    }),
  );
});
