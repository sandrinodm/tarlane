import { describe, expect, it } from '@effect/vitest';
import { Cause, Effect, Exit, Layer, Redacted } from 'effect';
import { FetchHttpClient } from 'effect/http';

import { dailyDownloadsSql } from './downloads.ts';
import {
  DownloadsQueryError,
  fetchDailyDownloads,
  inspectTarball,
  listGzipTarEntries,
  readGzipTarEntry,
  TarballCorrupt,
  TarballTooLarge,
  TarballTooManyEntries,
} from './effect.ts';

/**
 * Gzips bytes with the platform stream.
 */
async function gzip(input: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([new Uint8Array(input)])
    .stream()
    .pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Builds a Fetch-backed client whose `fetch` is `handler`, and the list of requests it saw.
 */
function withHandler(handler: (request: Request) => Response | Promise<Response>) {
  const requests: Array<Request> = [];
  const testFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    requests.push(request.clone());
    return handler(request);
  };
  const layer = FetchHttpClient.layer.pipe(
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, testFetch)),
  );
  return { layer, requests };
}

/**
 * Builds a minimal uncompressed tar archive with one file per `[path, content]` pair.
 */
function buildMiniTar(files: Array<[string, string]>): Uint8Array {
  const encoder = new TextEncoder();
  const blocks: Array<Uint8Array> = [];
  for (const [path, text] of files) {
    const content = encoder.encode(text);
    const headerBlock = new Uint8Array(512);
    headerBlock.set(encoder.encode(path), 0);
    headerBlock.set(encoder.encode('0000644\0'), 100);
    headerBlock.set(encoder.encode(`${content.byteLength.toString(8).padStart(11, '0')}\0`), 124);
    headerBlock.set(encoder.encode('0'), 156);
    headerBlock.set(encoder.encode('ustar\u000000'), 257);
    headerBlock.fill(32, 148, 156);
    const checksum = headerBlock.reduce((sum, byte) => sum + byte, 0);
    headerBlock.set(encoder.encode(`${checksum.toString(8).padStart(6, '0')}\0 `), 148);
    blocks.push(headerBlock, content);
    const pad = (512 - (content.byteLength % 512)) % 512;
    if (pad > 0) {
      blocks.push(new Uint8Array(pad));
    }
  }

  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of blocks) {
    out.set(part, offset);
    offset += part.byteLength;
  }

  return out;
}

/**
 * Wraps bytes as a single-chunk ReadableStream.
 */
function toStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

describe('streaming tar Effects', () => {
  it.effect('lists and reads entries without buffering the archive and fails typed on errors', () =>
    Effect.gen(function* () {
      const tar = buildMiniTar([
        ['package/index.js', 'first'],
        ['package/./index.js', 'second-value'],
      ]);
      const compressed = yield* Effect.promise(() => gzip(tar));
      const entries = yield* listGzipTarEntries(toStream(compressed), { maxBytes: tar.byteLength });
      expect(entries.map((entry) => entry.path)).toEqual(['index.js', 'index.js']);

      const file = yield* readGzipTarEntry(toStream(compressed), 'index.js', {
        maxBytes: tar.byteLength,
        maxFileBytes: 6,
      });
      expect(file?.truncated).toBe(true);
      expect(file?.entry.size).toBe('second-value'.length);
      expect(new TextDecoder().decode(file?.bytes)).toBe('second');

      const tooLarge = yield* listGzipTarEntries(toStream(compressed), {
        maxBytes: tar.byteLength - 1,
      }).pipe(Effect.flip);
      expect(tooLarge).toBeInstanceOf(TarballTooLarge);

      const corrupt = yield* readGzipTarEntry(
        toStream(new TextEncoder().encode('not-gzip')),
        'index.js',
      ).pipe(Effect.flip);
      expect(corrupt).toBeInstanceOf(TarballCorrupt);
    }),
  );
});

describe('inspectTarball', () => {
  const limits = { maxBytes: 10_000, maxReadmeBytes: 100, strict: true };
  const files: Array<[string, string]> = [
    ['package/package.json', '{}'],
    ['package/README.md', '# Hi'],
  ];

  it.effect('returns the README of a valid archive', () =>
    Effect.gen(function* () {
      const compressed = yield* Effect.promise(() => gzip(buildMiniTar(files)));
      expect(yield* inspectTarball(toStream(compressed), limits)).toEqual({
        hasBindingGyp: false,
        packageJson: '{}',
        readme: { filename: 'README.md', content: '# Hi' },
      });
    }),
  );

  it.effect('tells oversized, crowded and malformed archives apart', () =>
    Effect.gen(function* () {
      const tar = buildMiniTar(files);
      const compressed = yield* Effect.promise(() => gzip(tar));
      const tooLarge = yield* Effect.flip(
        inspectTarball(toStream(compressed), { ...limits, maxBytes: tar.byteLength - 1 }),
      );
      expect(tooLarge).toBeInstanceOf(TarballTooLarge);
      expect(tooLarge).toMatchObject({
        message: `unpacked tarball exceeds maximum size of ${tar.byteLength - 1} bytes`,
      });

      const tooMany = yield* Effect.flip(
        inspectTarball(toStream(compressed), { ...limits, maxEntries: 1 }),
      );
      expect(tooMany).toBeInstanceOf(TarballTooManyEntries);
      expect(tooMany).toMatchObject({ message: 'package tarball has more than 1 entries' });

      const unfinished = yield* Effect.promise(() => gzip(tar.subarray(0, -1024)));
      const corrupt = yield* Effect.flip(inspectTarball(toStream(unfinished), limits));
      expect(corrupt).toBeInstanceOf(TarballCorrupt);
    }),
  );

  it.effect('dies on an invalid limit', () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        inspectTarball(toStream(new Uint8Array()), { ...limits, maxBytes: -1 }),
      );
      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
    }),
  );
});

describe('fetchDailyDownloads', () => {
  const config = {
    accountId: 'acct id',
    apiToken: Redacted.make('secret-token'),
    dataset: 'npm_downloads',
  };
  const period = { start: '2026-01-01', end: '2026-01-02' };

  it.effect('zero-fills days and sums sampled counts', () => {
    const { layer } = withHandler(() =>
      Response.json({ data: [{ day: '2026-01-02 00:00:00', downloads: '5' }] }),
    );
    return fetchDailyDownloads(config, 'left-pad', period).pipe(
      Effect.provide(layer),
      Effect.map((days) =>
        expect(days).toEqual([
          { day: '2026-01-01', downloads: 0 },
          { day: '2026-01-02', downloads: 5 },
        ]),
      ),
    );
  });

  it.effect('skips rows without a string day and coerces bad counts to zero', () => {
    const { layer } = withHandler(() =>
      Response.json({
        data: [
          { day: 4 },
          { downloads: 9 },
          { day: '2026-01-01', downloads: 'x' },
          { day: '2026-01-02', downloads: 2.6 },
        ],
      }),
    );
    return fetchDailyDownloads(config, 'left-pad', period).pipe(
      Effect.provide(layer),
      Effect.map((days) =>
        expect(days).toEqual([
          { day: '2026-01-01', downloads: 0 },
          { day: '2026-01-02', downloads: 3 },
        ]),
      ),
    );
  });

  it.effect(
    'does not follow redirects with the bearer token and treats a 3xx as the status failure',
    () => {
      const { layer, requests } = withHandler(
        () => new Response(null, { status: 307, headers: { location: '/other' } }),
      );

      return Effect.gen(function* () {
        const error = yield* fetchDailyDownloads(config, 'left-pad', period).pipe(
          Effect.provide(layer),
          Effect.flip,
        );
        expect(error).toBeInstanceOf(DownloadsQueryError);
        expect(error.reason).toBe('status');
        expect(requests).toHaveLength(1);
        expect(requests[0]?.redirect).toBe('manual');
      });
    },
  );

  it.effect('sends the bearer token and the SQL as a text body', () => {
    const { layer, requests } = withHandler(() => Response.json({ data: [] }));

    return Effect.gen(function* () {
      yield* fetchDailyDownloads(config, 'left-pad', period).pipe(Effect.provide(layer));

      expect(requests).toHaveLength(1);
      const [request] = requests;
      expect(request?.method).toBe('POST');
      expect(request?.url).toBe(
        'https://api.cloudflare.com/client/v4/accounts/acct%20id/analytics_engine/sql',
      );
      expect(request?.headers.get('authorization')).toBe('Bearer secret-token');
      expect(request?.headers.get('content-type')).toBe('text/plain;charset=UTF-8');
      expect(request?.headers.get('traceparent')).toBeNull();
      expect(request?.headers.get('b3')).toBeNull();
      expect(yield* Effect.promise(() => request!.text())).toBe(
        dailyDownloadsSql('npm_downloads', 'left-pad', period),
      );
    });
  });

  it.effect('fails with reason status for a non-2xx answer', () => {
    const { layer, requests } = withHandler(() => new Response('nope', { status: 500 }));
    return fetchDailyDownloads(config, 'left-pad', period).pipe(
      Effect.provide(layer),
      Effect.flip,
      Effect.tap((error) =>
        Effect.sync(() => {
          expect(error).toBeInstanceOf(DownloadsQueryError);
          expect(error.reason).toBe('status');
          // The unread body is released.
          expect(requests[0]?.signal.aborted).toBe(true);
        }),
      ),
    );
  });

  it.effect('fails with reason transport when the request throws', () => {
    const { layer } = withHandler(() => {
      throw new Error('boom');
    });
    return fetchDailyDownloads(config, 'left-pad', period).pipe(
      Effect.provide(layer),
      Effect.flip,
      Effect.map((error) => expect(error.reason).toBe('transport')),
    );
  });

  it.effect('fails with reason decode for a body that is not JSON', () => {
    const { layer } = withHandler(() => new Response('<html>', { status: 200 }));
    return fetchDailyDownloads(config, 'left-pad', period).pipe(
      Effect.provide(layer),
      Effect.flip,
      Effect.map((error) => expect(error.reason).toBe('decode')),
    );
  });

  it.effect('fails with reason decode for JSON of the wrong shape', () => {
    const { layer } = withHandler(() => Response.json({ data: 'rows' }));
    return fetchDailyDownloads(config, 'left-pad', period).pipe(
      Effect.provide(layer),
      Effect.flip,
      Effect.map((error) => expect(error.reason).toBe('decode')),
    );
  });

  it.effect('rejects a name outside the allow-list without sending a request', () => {
    const { layer, requests } = withHandler(() => Response.json({ data: [] }));
    return fetchDailyDownloads(config, String.raw`x\' OR 1=1 --`, period).pipe(
      Effect.provide(layer),
      Effect.flip,
      Effect.tap((error) =>
        Effect.sync(() => {
          expect(error.reason).toBe('invalid_name');
          expect(requests).toHaveLength(0);
        }),
      ),
    );
  });
});
