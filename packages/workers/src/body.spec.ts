import { describe, expect, it } from '@effect/vitest';
import { Effect, Fiber } from 'effect';

import {
  BodyTooLarge,
  BodyUnreadable,
  contentLengthExceeds,
  readBodyBytes,
  readBodyText,
} from './body.ts';

/**
 * Builds a POST request around a stream body. Node requires `duplex` for stream bodies; workerd
 * ignores it.
 */
function streamRequest(body: ReadableStream, headers: Record<string, string> = {}): Request {
  return new Request('https://registry.test/upload', {
    method: 'POST',
    headers,
    body,
    duplex: 'half',
  } as RequestInit);
}

/**
 * Builds a request whose body streams the given chunks without a Content-Length.
 */
function chunkedRequest(
  chunks: Array<Uint8Array>,
  onCancel?: () => void,
  headers: Record<string, string> = {},
): Request {
  let index = 0;
  return streamRequest(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks[index++];
        if (chunk === undefined) {
          controller.close();
        } else {
          controller.enqueue(chunk);
        }
      },
      cancel() {
        onCancel?.();
      },
    }),
    headers,
  );
}

/**
 * Builds a request with an explicit, possibly lying, Content-Length header.
 */
function declaredRequest(contentLength: string, body = 'hello'): Request {
  return new Request('https://registry.test/upload', {
    method: 'PUT',
    headers: { 'Content-Length': contentLength },
    body,
  });
}

/**
 * Gzips text with the platform compression stream.
 */
async function gzip(text: string): Promise<ArrayBuffer> {
  return new Response(
    new Blob([text]).stream().pipeThrough(new CompressionStream('gzip')),
  ).arrayBuffer();
}

describe('contentLengthExceeds', () => {
  it('detects an oversized declared length', () => {
    expect(contentLengthExceeds(declaredRequest('11'), 10)).toBe(true);
    expect(contentLengthExceeds(declaredRequest('10'), 10)).toBe(false);
  });

  it('is false without a Content-Length header', () => {
    expect(contentLengthExceeds(chunkedRequest([]), 0)).toBe(false);
  });

  it('parses fractional and trailing-garbage lengths with parseInt in integer mode', () => {
    expect(contentLengthExceeds(declaredRequest('11.9'), 11)).toBe(false);
    expect(contentLengthExceeds(declaredRequest('12.9'), 11)).toBe(true);
    expect(contentLengthExceeds(declaredRequest('12abc'), 11, 'integer')).toBe(true);
  });

  it('ignores a non-numeric length in integer mode', () => {
    expect(contentLengthExceeds(declaredRequest('abc'), 1)).toBe(false);
  });

  it('uses Number() in number mode', () => {
    expect(contentLengthExceeds(declaredRequest('11.9'), 11, 'number')).toBe(true);
    expect(contentLengthExceeds(declaredRequest('11.1'), 11, 'number')).toBe(true);
    expect(contentLengthExceeds(declaredRequest('12abc'), 11, 'number')).toBe(false);
    expect(contentLengthExceeds(declaredRequest('abc'), 1, 'number')).toBe(false);
  });
});

describe('readBodyBytes', () => {
  it.effect('reads bodies at or under the cap', () =>
    Effect.gen(function* () {
      const bytes = yield* readBodyBytes(
        chunkedRequest([new Uint8Array([1, 2]), new Uint8Array([3])]),
        3,
      );
      expect(bytes).toEqual(new Uint8Array([1, 2, 3]));
    }),
  );

  it.effect('returns an empty result when there is no body', () =>
    Effect.gen(function* () {
      expect(yield* readBodyBytes(new Request('https://registry.test/'), 3)).toEqual(
        new Uint8Array(),
      );
    }),
  );

  it.effect('rejects a declared Content-Length over the cap without reading', () =>
    Effect.gen(function* () {
      let cancelled = false;
      const declared = chunkedRequest(
        [new Uint8Array(1)],
        () => {
          cancelled = true;
        },
        { 'Content-Length': '1000' },
      );
      const error = yield* Effect.flip(readBodyBytes(declared, 10));
      expect(error).toBeInstanceOf(BodyTooLarge);
      expect(error).toMatchObject({ maxBytes: 10 });
      expect(cancelled).toBe(false);
    }),
  );

  it.effect('cancels the unread body on declared overflow when asked to', () =>
    Effect.gen(function* () {
      let cancelled = false;
      const declared = chunkedRequest(
        [new Uint8Array(1)],
        () => {
          cancelled = true;
        },
        { 'Content-Length': '1000' },
      );
      const error = yield* Effect.flip(
        readBodyBytes(declared, 10, { declaredLength: 'number', cancelOnDeclaredOverflow: true }),
      );
      expect(error).toBeInstanceOf(BodyTooLarge);
      expect(cancelled).toBe(true);
    }),
  );

  it.effect('swallows a failing cancel on declared overflow', () =>
    Effect.gen(function* () {
      const request = streamRequest(
        new ReadableStream({
          cancel() {
            throw new Error('cancel failed');
          },
        }),
        { 'Content-Length': '1000' },
      );
      const error = yield* Effect.flip(
        readBodyBytes(request, 10, { cancelOnDeclaredOverflow: true }),
      );
      expect(error).toBeInstanceOf(BodyTooLarge);
    }),
  );

  it.effect('cancels a chunked body as soon as it crosses the cap', () =>
    Effect.gen(function* () {
      let cancelled = false;
      const request = chunkedRequest(
        [new Uint8Array(2), new Uint8Array(2), new Uint8Array(2)],
        () => {
          cancelled = true;
        },
      );
      const error = yield* Effect.flip(readBodyBytes(request, 3));
      expect(error).toBeInstanceOf(BodyTooLarge);
      expect(cancelled).toBe(true);
    }),
  );

  it.effect('reports a failing body stream as unreadable', () =>
    Effect.gen(function* () {
      const request = streamRequest(
        new ReadableStream({
          start(controller) {
            controller.error(new Error('connection reset'));
          },
        }),
      );
      const error = yield* Effect.flip(readBodyBytes(request, 3));
      expect(error).toBeInstanceOf(BodyUnreadable);
    }),
  );

  // The interrupted read waits on real time, so this one runs on the live clock.
  it.live('cancels the stream when the reading fiber is interrupted', () =>
    Effect.gen(function* () {
      let cancelled = false;
      const request = streamRequest(
        new ReadableStream({
          pull() {
            return new Promise(() => {
              // Intentionally never settles so the fiber can be interrupted mid-read.
            });
          },
          cancel() {
            cancelled = true;
          },
        }),
      );
      const fiber = yield* Effect.forkChild(readBodyBytes(request, 10));
      yield* Effect.sleep(10);
      yield* Fiber.interrupt(fiber);

      expect(cancelled).toBe(true);
    }),
  );

  it.effect('does not decode gzip unless asked to', () =>
    Effect.gen(function* () {
      const compressed = yield* Effect.promise(() => gzip('hello'));
      const request = new Request('https://registry.test/upload', {
        method: 'POST',
        body: compressed,
        headers: { 'Content-Encoding': 'gzip' },
      });
      const bytes = yield* readBodyBytes(request, 1000);
      expect(bytes).toEqual(new Uint8Array(compressed));
    }),
  );

  it.effect('decodes gzip bodies, matching the header case-insensitively', () =>
    Effect.gen(function* () {
      const request = new Request('https://registry.test/upload', {
        method: 'POST',
        body: yield* Effect.promise(() => gzip('hello')),
        headers: { 'Content-Encoding': 'GZip' },
      });
      const text = yield* readBodyText(request, 1000, { gunzip: true });
      expect(text).toBe('hello');
    }),
  );

  it.effect('applies the limit to decompressed gzip bytes', () =>
    Effect.gen(function* () {
      const compressed = yield* Effect.promise(() => gzip(`{"a":"${'x'.repeat(100_000)}"}`));
      expect(compressed.byteLength).toBeLessThan(1000);
      const request = new Request('https://registry.test/upload', {
        method: 'POST',
        body: compressed,
        headers: { 'Content-Encoding': 'gzip' },
      });
      const error = yield* Effect.flip(readBodyBytes(request, 10_000, { gunzip: true }));
      expect(error).toBeInstanceOf(BodyTooLarge);
    }),
  );

  it.effect('rejects a chunked gzip stream whose compressed bytes exceed the cap', () =>
    Effect.gen(function* () {
      const emptyMember = new Uint8Array(yield* Effect.promise(() => gzip('')));
      expect(emptyMember.byteLength).toBeGreaterThan(10);

      let cancelled = false;
      const chunks = Array.from({ length: 10 }, () => emptyMember);
      const request = chunkedRequest(
        chunks,
        () => {
          cancelled = true;
        },
        { 'Content-Encoding': 'gzip' },
      );
      const error = yield* Effect.flip(readBodyBytes(request, 50, { gunzip: true }));
      expect(error).toBeInstanceOf(BodyTooLarge);
      expect(error).toMatchObject({ maxBytes: 50 });
      expect(cancelled).toBe(true);
    }),
  );

  it.effect('reports an undecodable gzip body as unreadable', () =>
    Effect.gen(function* () {
      const request = new Request('https://registry.test/upload', {
        method: 'POST',
        body: 'definitely not gzip',
        headers: { 'Content-Encoding': 'gzip' },
      });
      const error = yield* Effect.flip(readBodyBytes(request, 1000, { gunzip: true }));
      expect(error).toBeInstanceOf(BodyUnreadable);
    }),
  );
});

describe('readBodyText', () => {
  it.effect('decodes UTF-8 without failing on invalid sequences', () =>
    Effect.gen(function* () {
      const request = chunkedRequest([new Uint8Array([0x68, 0x69, 0xff])]);
      expect(yield* readBodyText(request, 10)).toBe('hi\uFFFD');
    }),
  );

  it.effect('fails like readBodyBytes when the body is too large', () =>
    Effect.gen(function* () {
      const request = new Request('https://registry.test/pkg', {
        method: 'PUT',
        body: '12345678901',
      });
      const error = yield* Effect.flip(readBodyText(request, 10));
      expect(error).toBeInstanceOf(BodyTooLarge);
    }),
  );
});
