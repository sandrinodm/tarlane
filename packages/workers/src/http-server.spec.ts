import { describe, expect, it } from '@effect/vitest';
import { Cause, Effect } from 'effect';
import { HttpServerError, HttpServerResponse } from 'effect/http';

import { propagateInterrupt, serverResponse, withoutBodyForHead } from './http-server.ts';

/**
 * Builds a response whose stream records whether it was cancelled.
 */
function streamed() {
  const state = { cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      state.cancelled = true;
    },
  });
  const response = new Response(body, { status: 206, headers: { ETag: '"abc"' } });
  return { body, response, state };
}

describe('serverResponse', () => {
  it('keeps the status, headers and the original stream', () => {
    const { body, response } = streamed();
    const web = HttpServerResponse.toWeb(serverResponse(response));
    expect(web.status).toBe(206);
    expect(web.headers.get('ETag')).toBe('"abc"');
    expect(web.body).toBe(body);
  });
});

describe('withoutBodyForHead', () => {
  it('drops and cancels the body of a HEAD response but keeps its headers', async () => {
    const { response, state } = streamed();
    const head = withoutBodyForHead(
      new Request('https://registry.test/', { method: 'HEAD' }),
      response,
    );
    expect(head.status).toBe(206);
    expect(head.headers.get('ETag')).toBe('"abc"');
    expect(await head.text()).toBe('');
    expect(state.cancelled).toBe(true);
  });

  it('returns other responses untouched', () => {
    const { response } = streamed();
    expect(withoutBodyForHead(new Request('https://registry.test/'), response)).toBe(response);
  });
});

describe('propagateInterrupt', () => {
  it.effect('keeps the annotation that tells a client abort from a shutdown', () =>
    Effect.gen(function* () {
      const statusOf = Effect.fnUntraced(function* (cause: Cause.Cause<never>) {
        const propagated = yield* propagateInterrupt(cause).pipe(Effect.sandbox, Effect.flip);
        const [response] = yield* HttpServerError.causeResponse(propagated);
        return response.status;
      });
      const shutdown = Cause.interrupt();
      const clientAbort = Cause.annotate(shutdown, HttpServerError.ClientAbort.annotation);
      expect(yield* statusOf(clientAbort)).toBe(499);
      expect(yield* statusOf(shutdown)).toBe(503);
    }),
  );
});
