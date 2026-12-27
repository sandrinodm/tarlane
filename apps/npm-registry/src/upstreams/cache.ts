import { Hashing, Ids, toHex } from '@tarlane/crypto';
import { ObjectStorage, StorageError } from '@tarlane/storage';
import { runInBackground } from '@tarlane/workers';
import { Cause, Effect, Exit, Option, Redacted, Schema } from 'effect';

import { RegistryConfig } from '../runtime/config.ts';
import { CacheCopyAbandoned, fanOutWithBoundedLag } from './fan-out.ts';
import { sanitizeTarballContentType, TARBALL_SANDBOX_CSP } from './pin.ts';

export { CacheCopyAbandoned, fanOutWithBoundedLag } from './fan-out.ts';
export {
  forgetUpstreamMetadata,
  recallUpstreamMetadata,
  rememberUpstreamMetadata,
  upstreamMetadataCacheRequest,
} from './metadata-cache.ts';
export {
  sanitizeTarballContentType,
  signTarballPins,
  signUpstreamPin,
  TARBALL_SANDBOX_CSP,
  verifyUpstreamPin,
} from './pin.ts';

/**
 * Custom-metadata flag marking a cached tarball whose digests were verified.
 *
 * Only the verified copy step writes it, so readers can refuse any object that lacks it.
 */
const VERIFIED_METADATA_KEY = 'verified';

/**
 * Largest tarball copied into the cache. Bigger ones are streamed to the client only, so one
 * download can never occupy the cache fill (and its buffers) for long.
 */
const MAX_CACHEABLE_TARBALL_BYTES = 128 * 1024 * 1024;

/**
 * Most bytes the cache copy may fall behind the client before it is abandoned.
 *
 * The body is fanned out by hand instead of `tee()`: a tee queues without a bound for whichever
 * branch reads slower, so a stalled R2 write (or a stalled client) would pull the whole tarball
 * into Worker memory.
 */
const MAX_CACHE_LAG_BYTES = 8 * 1024 * 1024;

/**
 * Encodes an array of string components into a stable JSON string for hashing.
 */
const encodeIdentitySource = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/**
 * Names the metadata variant for a release-age policy.
 *
 * Filtered documents are remembered for outage fallback, and a remembered document says nothing
 * about a stricter policy set since. The policy is part of the key, so a fallback only ever serves
 * what the current policy produced.
 */
export function upstreamMetadataVariant(
  kind: 'full' | 'install',
  minReleaseAgeSeconds: number,
): string {
  return minReleaseAgeSeconds > 0 ? `${kind}-aged-${minReleaseAgeSeconds}` : `${kind}-raw`;
}

/**
 * Names the source of cached content. The configured URL can change under the same stable id, and
 * any URL credentials must stay out of cache keys.
 */
export const upstreamCacheIdentity = Effect.fnUntraced(function* (upstream: {
  id: string;
  url: string;
}) {
  const hashing = yield* Hashing;
  const { oidcReplayHashSecret } = yield* RegistryConfig;
  const source = encodeIdentitySource(['npm.upstream.cache', upstream.id, upstream.url]);
  if (Option.isSome(oidcReplayHashSecret)) {
    const secret = Redacted.value(oidcReplayHashSecret.value);
    return toHex(yield* hashing.hmacSha256(secret, source));
  }

  // The URL can contain credentials in userinfo or the path. Without a
  // deployment secret, only bare origins get a cache identity and validator.
  const url = URL.parse(upstream.url);
  if (url === null || url.href !== `${url.origin}/`) {
    return null;
  }

  return yield* hashing.digestHex('SHA-256', source);
});

/**
 * Wraps an upstream validator so it can only be used with its own registry and URL.
 */
export function upstreamEntityTag(identity: string, etag: string): string {
  const weak = etag.startsWith('W/') ? 'W/' : '';
  return `${weak}"${identity}:${encodeURIComponent(etag)}"`;
}

/**
 * Valid entity tag bytes after decoding a client validator.
 */
const ENTITY_TAG = /^(?:W\/)?"[\u0021\u0023-\u007E\u0080-\u00FF]*"$/u;

/**
 * Recovers validators issued for this source; older and foreign validators are ignored.
 */
export function upstreamConditionalHeader(
  request: Request,
  identity: string | null,
): string | null {
  if (identity === null) {
    return null;
  }

  const header = request.headers.get('If-None-Match');
  if (header?.trim() === '*') {
    return '*';
  }

  const prefix = `"${identity}:`;
  const tags = [];
  for (const value of header?.split(',') ?? []) {
    const tag = value.trim().replace(/^W\//iu, '');
    if (tag.startsWith(prefix) && tag.endsWith('"')) {
      try {
        const decoded = decodeURIComponent(tag.slice(prefix.length, -1));
        if (ENTITY_TAG.test(decoded)) {
          tags.push(decoded);
        }
      } catch {
        continue;
      }
    }
  }

  return tags.length === 0 ? null : tags.join(', ');
}

/**
 * Describes how an HTTP cache may store passthrough tarballs. Shared caches revalidate because
 * upstream routing and install policy are configurable.
 */
export function upstreamTarballCacheControl(shared: boolean, status: number): string {
  if (status === 206) {
    return 'no-store';
  }

  return `${shared ? 'public' : 'private'}, max-age=0, must-revalidate`;
}

/**
 * Builds the R2 key for a cached upstream tarball.
 *
 * Tarballs are immutable per upstream, package, and filename, so a cached copy can be served for as
 * long as the upstream itself would.
 */
export function upstreamTarballCacheKey(
  identity: string,
  packageName: string,
  tarballName: string,
): string {
  return [
    'npm-cache',
    'tarballs',
    identity,
    encodeURIComponent(packageName),
    encodeURIComponent(tarballName),
  ].join('/');
}

/**
 * Returns a cached upstream tarball response, honouring If-None-Match.
 */
export const readCachedTarball = Effect.fn('readCachedTarball')(function* (
  key: string,
  request: Request,
  identity: string,
  shared: boolean,
) {
  const storage = yield* ObjectStorage;
  const object = yield* storage.get(key).pipe(
    Effect.tapError((error) =>
      Effect.logWarning('upstream tarball cache read failed', Cause.fail(error)).pipe(
        Effect.annotateLogs({ event: 'npm.upstream.cache_read_failed', key }),
      ),
    ),
    Effect.orElseSucceed(() => null),
  );
  if (object === null) {
    return null;
  }

  if (object.customMetadata?.[VERIFIED_METADATA_KEY] !== '1') {
    yield* Effect.tryPromise({
      try: () => object.body.cancel(),
      catch: () => 'cancel_failed' as const,
    }).pipe(Effect.ignore);
    return null;
  }

  const headers = new Headers({
    'Accept-Ranges': 'bytes',
    'Cache-Control': upstreamTarballCacheControl(shared, 200),
    Vary: 'Authorization',
    'Content-Length': String(object.size),
    'Content-Type': sanitizeTarballContentType(object.httpMetadata?.contentType),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': TARBALL_SANDBOX_CSP,
    ETag: upstreamEntityTag(identity, object.httpEtag),
  });
  const ifNoneMatch = upstreamConditionalHeader(request, identity);
  if (
    ifNoneMatch === '*' ||
    ifNoneMatch?.split(',').some((value) => value.trim() === object.httpEtag)
  ) {
    yield* Effect.tryPromise({
      try: () => object.body.cancel(),
      catch: () => 'cancel_failed' as const,
    }).pipe(Effect.ignore);
    return new Response(null, { status: 304, headers });
  }

  return new Response(object.body, { status: 200, headers });
});

/**
 * Digests of a streamed tarball, in the encodings npm manifests use.
 */
export type TarballDigests = {
  /**
   * SRI string, `sha512-<base64>`.
   */
  integrity: string;

  /**
   * Hex SHA-1, npm's legacy `shasum`.
   */
  shasum: string;
};

/**
 * Options for streaming and caching one upstream tarball.
 */
export type CacheTarballOptions<R> = {
  /**
   * Final R2 cache key for the verified tarball.
   */
  readonly key: string;

  /**
   * Upstream tarball byte stream.
   */
  readonly body: ReadableStream<Uint8Array>;

  /**
   * Declared `Content-Length` header value, or null when absent.
   */
  readonly contentLength: string | null;

  /**
   * Upstream `Content-Type` header value, or null when absent.
   */
  readonly contentType: string | null;

  /**
   * Confirms the streamed digests against the upstream manifest before publishing to the cache.
   */
  readonly verify: (digests: TarballDigests) => Effect.Effect<boolean, never, R>;

  /**
   * Optional byte budget overrides for tests.
   */
  readonly limits?: {
    /**
     * Maximum tarball length eligible for caching.
     */
    readonly maxCacheableBytes?: number | undefined;

    /**
     * Maximum lag budget between client and cache branches.
     */
    readonly maxLagBytes?: number | undefined;
  };
};

/**
 * Streams an upstream tarball to the client while copying it into R2.
 *
 * Only complete responses with a known length are cached; the copy finishes in the background so
 * the client is not slowed down by the write. The bytes are digested as they stream into a
 * temporary key that readers never see. Only when `verify` confirms the digests match the upstream
 * manifest is the object copied to the final key, flagged as verified, so a corrupted or tampered
 * response is never readable from the cache, not even briefly.
 */
export const cacheTarballWhileStreaming = Effect.fn('cacheTarballWhileStreaming')(function* <R>(
  options: CacheTarballOptions<R>,
) {
  const { key, body, contentLength, contentType, verify, limits = {} } = options;
  const length = contentLength === null ? Number.NaN : Number(contentLength);
  if (
    !Number.isSafeInteger(length) ||
    length <= 0 ||
    length > (limits.maxCacheableBytes ?? MAX_CACHEABLE_TARBALL_BYTES)
  ) {
    return body;
  }

  const storage = yield* ObjectStorage;
  const ids = yield* Ids;
  const tempKey = `${key}.fill-${yield* ids.uuid}`;
  const resolvedContentType = sanitizeTarballContentType(contentType);
  const {
    client: clientStream,
    cache: cacheStream,
    abandonedReason,
    abandonedSignal,
  } = fanOutWithBoundedLag(body, limits.maxLagBytes ?? MAX_CACHE_LAG_BYTES, length);

  const copyAndPublish = Effect.gen(function* () {
    const digests = yield* writeCacheCopy({
      source: cacheStream,
      key: tempKey,
      contentType: resolvedContentType,
      length,
    });
    const verified = yield* verify(digests);
    if (!verified) {
      yield* Effect.logWarning('upstream tarball digest mismatch; cached copy discarded').pipe(
        Effect.annotateLogs({
          event: 'npm.upstream.cache_fill_failed',
          key,
          integrity: digests.integrity,
        }),
      );
      return undefined;
    }

    // Publish the verified bytes under the final key in one atomic put.
    const staged = yield* storage.get(tempKey);
    if (staged === null) {
      return yield* new StorageError({
        operation: 'getStaged',
        key: tempKey,
        cause: new Error('staged tarball cache object is missing'),
      });
    }

    yield* storage.put(key, staged.body, {
      httpMetadata: { contentType: resolvedContentType },
      customMetadata: { [VERIFIED_METADATA_KEY]: '1' },
    });
    return undefined;
  });
  const abandonedWhileCopying = Effect.promise(() => abandonedSignal).pipe(
    Effect.flatMap((reason) => Effect.fail(new CacheCopyAbandoned({ reason }))),
  );
  const fill = Effect.raceFirst(copyAndPublish, abandonedWhileCopying).pipe(
    Effect.ensuring(storage.deleteQuietly([tempKey])),
    // An interrupted fill is not a failure worth a log line.
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) {
        return Effect.void;
      }

      // Dropping the copy because it lagged is the design working, not a fault.
      const reason = abandonedReason();
      return reason === null
        ? Effect.logWarning('upstream tarball cache fill failed', cause).pipe(
            Effect.annotateLogs({ event: 'npm.upstream.cache_fill_failed', key }),
          )
        : Effect.logInfo('upstream tarball cache copy abandoned').pipe(
            Effect.annotateLogs({ event: 'npm.upstream.cache_fill_abandoned', key, reason }),
          );
    }),
  );
  yield* runInBackground(fill);
  return clientStream;
});

/**
 * What {@link writeCacheCopy} copies and where.
 */
export type CacheCopyInput = {
  /**
   * Tee branch of the upstream body that feeds the cache.
   */
  source: ReadableStream<Uint8Array>;

  /**
   * Temporary R2 key the bytes are written to.
   */
  key: string;

  /**
   * Content type stored with the temporary object.
   */
  contentType: string;

  /**
   * Exact body length in bytes; R2 needs it up front for a streamed put.
   */
  length: number;
};

/**
 * Writes a tarball stream to R2 and digests it on the way, returning the digests once the object is
 * stored.
 *
 * The R2 put and the copy that feeds it run side by side, and either failing stops the other, even
 * when the caller runs uninterruptibly (as the request fiber of an `effect/http` edge does). Each
 * side is therefore interruptible on its own: otherwise a failed put would leave the copy reading,
 * and the tee behind it buffering, the whole remaining body. When the copy fails or is interrupted,
 * the source is cancelled and the writers are aborted, also if the copy never got to run.
 */
export const writeCacheCopy = Effect.fn('writeCacheCopy')(function* (input: CacheCopyInput) {
  const storage = yield* ObjectStorage;
  const fixed = new FixedLengthStream(input.length);
  const sha512 = new crypto.DigestStream('SHA-512');
  const sha1 = new crypto.DigestStream('SHA-1');
  // Both digests reject when the copy aborts; settle them up front so a failed
  // fill never surfaces as an unhandled rejection.
  const digestsReady = Promise.all([sha512.digest, sha1.digest]);
  digestsReady.catch(() => undefined);

  yield* Effect.acquireUseRelease(
    Effect.sync(() => {
      const writers = [fixed.writable, sha512, sha1].map((target) => target.getWriter());
      for (const writer of writers) {
        // `closed` rejects on abort; the pump reports the error instead.
        writer.closed.catch(() => undefined);
      }

      return { reader: input.source.getReader(), writers };
    }),
    ({ reader, writers }) =>
      Effect.all(
        [
          Effect.interruptible(
            storage.put(input.key, fixed.readable, {
              httpMetadata: { contentType: input.contentType },
            }),
          ),
          Effect.interruptible(
            Effect.tryPromise({
              try: (signal) => pump(reader, writers, signal),
              catch: (cause) => new StorageError({ operation: 'cacheCopy', key: input.key, cause }),
            }),
          ),
        ],
        { concurrency: 2, discard: true },
      ),
    ({ reader, writers }, exit) =>
      Exit.isSuccess(exit)
        ? Effect.void
        : Effect.sync(() => {
            // None of these promises is awaited: aborting a writer waits for a
            // write that nobody reads any more, and cancelling one branch of a
            // tee settles only when the other branch is done as well.
            const reason = Cause.squash(exit.cause);
            for (const writer of writers) {
              writer.abort(reason).catch(() => undefined);
            }

            reader.cancel(reason).catch(() => undefined);
          }),
  );
  const [sha512Digest, sha1Digest] = yield* Effect.tryPromise({
    try: () => digestsReady,
    catch: (cause) => new StorageError({ operation: 'cacheDigest', key: input.key, cause }),
  });
  return {
    integrity: `sha512-${base64(new Uint8Array(sha512Digest))}`,
    shasum: toHex(new Uint8Array(sha1Digest)),
  } satisfies TarballDigests;
});

/**
 * Moves every chunk from the reader to all writers and closes the writers.
 *
 * Stops quietly once the signal is aborted; the caller's release step then aborts the writers.
 */
function pump(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  writers: Array<WritableStreamDefaultWriter<Uint8Array>>,
  signal: AbortSignal,
): Promise<void> {
  /**
   * Reads one chunk and forwards it to every writer until done or aborted.
   */
  const step = (): Promise<void> => {
    if (signal.aborted) {
      return Promise.resolve();
    }

    return reader.read().then((next) => {
      if (signal.aborted) {
        return undefined;
      }

      if (next.done) {
        return Promise.all(writers.map((writer) => writer.close())).then(() => undefined);
      }

      return Promise.all(writers.map((writer) => writer.write(next.value))).then(step);
    });
  };
  return step();
}

/**
 * Base64-encodes bytes.
 */
function base64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary);
}
