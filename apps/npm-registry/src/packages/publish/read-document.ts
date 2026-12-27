import { contentLengthExceeds, IncomingRequest } from '@tarlane/workers';
import { Effect, Schema } from 'effect';

import { RegistryConfig } from '../../runtime/config.ts';
import { RegistryError } from '../../runtime/errors.ts';
import { failure, invalid } from './failures.ts';
import { parsePublishJson } from './json-stream.ts';
import { asByteStream, makeTarballSpool, spoolTarball } from './tarball-storage.ts';

/**
 * Raised when a document that may only update metadata carries an attachment.
 */
export class PublishAttachmentRefused extends Schema.TaggedError<PublishAttachmentRefused>()(
  'PublishAttachmentRefused',
  {},
) {}

/**
 * Structural guard matching {@link PublishAttachmentRefused} values.
 */
const isAttachmentRefused = Schema.is(PublishAttachmentRefused);

/**
 * Structural guard matching {@link RegistryError} values.
 */
const isRegistryError = Schema.is(RegistryError);

/**
 * Builds the 413 failure for a request body that exceeds the configured size budget.
 */
function payloadTooLarge(): RegistryError {
  return failure(
    413,
    'payload_too_large',
    'request body exceeds configured limit',
    'E_PAYLOAD_TOO_LARGE',
  );
}

/**
 * Counts compressed bytes before gzip decompression and aborts the stream as soon as the limit is
 * exceeded so chunked gzip streams with zero-output members cannot bypass `maxJsonBodyBytes`.
 */
function capCompressedStream(body: ReadableStream<Uint8Array>, maxBytes: number) {
  let received = 0;
  let limitExceeded = false;
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.byteLength;
      if (received > maxBytes) {
        limitExceeded = true;
        controller.error(payloadTooLarge());
        return;
      }

      controller.enqueue(chunk);
    },
  });
  return {
    stream: asByteStream(body.pipeThrough(counter)),
    exceeded: () => limitExceeded,
  };
}

/**
 * Opens the request body as decoded bytes within the configured limit and hands it to `parse`.
 */
const withRequestDocument = Effect.fnUntraced(function* <A, E, R>(
  parse: (stream: ReadableStream<Uint8Array>) => Effect.Effect<A, E, R>,
) {
  const request = yield* IncomingRequest;
  const config = yield* RegistryConfig;
  if (contentLengthExceeds(request, config.maxJsonBodyBytes)) {
    return yield* payloadTooLarge();
  }

  const body = request.body;
  if (body === null) {
    return yield* invalid('request body must be valid JSON');
  }

  if (request.headers.get('Content-Encoding')?.toLowerCase() === 'gzip') {
    const compressed = capCompressedStream(asByteStream(body), config.maxJsonBodyBytes);
    const stream = asByteStream(compressed.stream.pipeThrough(new DecompressionStream('gzip')));
    return yield* parse(stream).pipe(
      Effect.mapError((error) => (compressed.exceeded() ? payloadTooLarge() : error)),
    );
  }

  return yield* parse(asByteStream(body));
});

/**
 * Reads the publish document of a caller who may upload, spooling its tarball before JSON
 * validation finishes.
 */
export const readPublishDocument = Effect.fn('Publish.readPublishDocument')(function* () {
  return yield* withRequestDocument((stream) => parsePublishDocumentStream(stream, true));
});

/**
 * Reads a document that may only update metadata, such as the packument `npm deprecate` sends.
 *
 * Fails with {@link PublishAttachmentRefused} at the first attachment, before reading its data, so
 * the caller can answer with the reason uploads are not allowed instead of a size limit.
 */
export const readMetadataDocument = Effect.fn('Publish.readMetadataDocument')(function* () {
  const { maxJsonBodyBytes, maxReadmeBytes } = yield* RegistryConfig;
  return yield* withRequestDocument((stream) =>
    Effect.tryPromise({
      try: () =>
        parsePublishJson(stream, {
          maxBytes: maxJsonBodyBytes,
          maxReadmeBytes,
          spoolTarball: null,
          refuseAttachments: () => new PublishAttachmentRefused(),
        }),
      catch: (cause) => (isAttachmentRefused(cause) ? cause : asPublishParseError(cause)),
    }),
  );
});

/**
 * Reads a request or legacy stored document using the same bounded JSON parser. `mayUpload` tells
 * whether an inline tarball is spooled to storage or scanned and dropped.
 */
export const parsePublishDocumentStream = Effect.fn('Publish.parsePublishDocumentStream')(
  function* (stream: ReadableStream<Uint8Array>, mayUpload: boolean) {
    const { maxJsonBodyBytes, maxReadmeBytes, maxPublishBytes } = yield* RegistryConfig;
    const options = { maxBytes: maxJsonBodyBytes, maxReadmeBytes };
    if (!mayUpload) {
      return yield* Effect.tryPromise({
        try: () => parsePublishJson(stream, { ...options, spoolTarball: null }),
        catch: asPublishParseError,
      });
    }

    const { storage, state } = yield* makeTarballSpool();
    return yield* storage
      .use('spoolPublishDocument', state.key, (bucket) =>
        parsePublishJson(stream, {
          ...options,
          spoolTarball: (consume) => {
            state.opened = true;
            return spoolTarball(bucket, state.key, maxPublishBytes, consume);
          },
        }),
      )
      .pipe(
        Effect.catchTag('StorageError', (error) =>
          Effect.fail(isRegistryError(error.cause) ? error.cause : error),
        ),
      );
  },
);

/**
 * Keeps syntax and size failures and maps transport failures to the npm JSON envelope.
 */
function asPublishParseError(cause: unknown): RegistryError {
  return isRegistryError(cause) ? cause : invalid('request body could not be decoded');
}
