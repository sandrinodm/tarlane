import { describe, expect, it } from '@effect/vitest';
import { Effect, Layer, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';

import { resolveTrustedPublisherIdentity, TrustedPublisherIdentityUnresolved } from './effect.ts';

/**
 * One `fetch` call made by the client under test.
 */
type FetchCall = {
  /**
   * URL requested.
   */
  url: string;

  /**
   * Options passed to `fetch`, including the merged request headers.
   */
  init: RequestInit;
};

/**
 * Extracts the string URL from any `fetch` request input without invoking `Object#toString`.
 */
function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') {
    return input;
  }

  if ('url' in input) {
    return input.url;
  }

  return input.href;
}

/**
 * Builds a Fetch-backed `HttpClient` layer whose `fetch` answers from `handler`, and the calls it
 * saw.
 */
function withFetch(handler: (call: FetchCall) => Response | Promise<Response>) {
  const calls: Array<FetchCall> = [];
  const testFetch: typeof fetch = async (input, init = {}) => {
    const call = { url: requestUrl(input), init };
    calls.push(call);
    return handler(call);
  };
  const layer = FetchHttpClient.layer.pipe(
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, testFetch)),
  );
  return { layer, calls };
}

const github = { provider: 'github', claims: { repository: 'tarlane-dev/registry' } } as const;
const gitlab = {
  provider: 'gitlab',
  claims: { project_path: 'tarlane/platform/registry' },
} as const;
const userAgent = 'tarlane-trusted-publisher-resolver';

describe('resolveTrustedPublisherIdentity', () => {
  it.effect.each([
    { provider: 'github', claims: { repository: '../user' } },
    { provider: 'github', claims: { repository: 'acme/..' } },
    { provider: 'github', claims: { repository: 'acme/repo/extra' } },
    { provider: 'gitlab', claims: { project_path: '../x' } },
    { provider: 'gitlab', claims: { project_path: 'group/..' } },
  ] as const)('refuses the malformed claim %j without a request', (input) => {
    const { layer, calls } = withFetch(() =>
      Response.json({ id: 1, owner: { id: 2 }, namespace: { id: 2 } }),
    );
    return Effect.gen(function* () {
      const error = yield* Effect.flip(resolveTrustedPublisherIdentity(input));
      expect(error).toBeInstanceOf(TrustedPublisherIdentityUnresolved);
      expect(error.reason).toBe('invalid_claim');
      expect(calls).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect('resolves immutable GitHub repository ids from public repository claims', () => {
    const { layer, calls } = withFetch(() =>
      Response.json({ id: 123_456_789, owner: { id: 987_654_321 } }),
    );
    return Effect.gen(function* () {
      expect(yield* resolveTrustedPublisherIdentity(github)).toEqual({
        repositoryId: '123456789',
        repositoryOwnerId: '987654321',
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe('https://api.github.com/repos/tarlane-dev/registry');
      expect(calls[0]?.init.method).toBe('GET');
      expect(calls[0]?.init.redirect).toBe('manual');
      expect(Object.fromEntries(new Headers(calls[0]?.init.headers))).toEqual({
        accept: 'application/vnd.github+json',
        'user-agent': userAgent,
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect('resolves immutable GitLab project ids from project path claims', () => {
    const { layer, calls } = withFetch(() =>
      Response.json({ id: 123_456_789, namespace: { id: 987_654_321 } }),
    );
    return Effect.gen(function* () {
      expect(yield* resolveTrustedPublisherIdentity(gitlab)).toEqual({
        repositoryId: '123456789',
        repositoryOwnerId: '987654321',
      });
      expect(calls[0]?.url).toBe(
        'https://gitlab.com/api/v4/projects/tarlane%2Fplatform%2Fregistry',
      );
      expect(calls[0]?.init.redirect).toBe('manual');
      expect(Object.fromEntries(new Headers(calls[0]?.init.headers))).toEqual({
        accept: 'application/json',
        'user-agent': userAgent,
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect('accepts numeric and string ids and ignores other keys', () => {
    const { layer } = withFetch(() =>
      Response.json({ id: '42', owner: { id: 7, login: 'x' }, name: 'registry', private: false }),
    );
    return Effect.gen(function* () {
      expect(yield* resolveTrustedPublisherIdentity(github)).toEqual({
        repositoryId: '42',
        repositoryOwnerId: '7',
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect('sends the GitHub token as a bearer credential when configured', () => {
    const { layer, calls } = withFetch(() => Response.json({ id: 1, owner: { id: 2 } }));
    return Effect.gen(function* () {
      yield* resolveTrustedPublisherIdentity(github, {
        githubToken: Redacted.make('ghp_secret'),
        gitlabToken: Redacted.make('glpat_other'),
      });

      const headers = new Headers(calls[0]?.init.headers);
      expect(headers.get('authorization')).toBe('Bearer ghp_secret');
      expect(headers.get('private-token')).toBeNull();
    }).pipe(Effect.provide(layer));
  });

  it.effect('sends the GitLab token as PRIVATE-TOKEN when configured', () => {
    const { layer, calls } = withFetch(() => Response.json({ id: 1, namespace: { id: 2 } }));
    return Effect.gen(function* () {
      yield* resolveTrustedPublisherIdentity(gitlab, {
        githubToken: Redacted.make('ghp_other'),
        gitlabToken: Redacted.make('glpat_secret'),
      });

      const headers = new Headers(calls[0]?.init.headers);
      expect(headers.get('private-token')).toBe('glpat_secret');
      expect(headers.get('authorization')).toBeNull();
    }).pipe(Effect.provide(layer));
  });

  it.effect('trims tokens and ignores whitespace-only ones', () => {
    const { layer, calls } = withFetch(() => Response.json({ id: 1, owner: { id: 2 } }));
    return Effect.gen(function* () {
      yield* resolveTrustedPublisherIdentity(github, {
        githubToken: Redacted.make('  ghp_padded \n'),
      });
      yield* resolveTrustedPublisherIdentity(github, { githubToken: Redacted.make('   ') });
      yield* resolveTrustedPublisherIdentity(github, {});

      expect(new Headers(calls[0]?.init.headers).get('authorization')).toBe('Bearer ghp_padded');
      expect(new Headers(calls[1]?.init.headers).get('authorization')).toBeNull();
      expect(new Headers(calls[2]?.init.headers).get('authorization')).toBeNull();
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([401, 403, 404])(
    'explains private repository configuration on a %i response',
    (status) => {
      const { layer } = withFetch(() => Response.json({}, { status }));
      return Effect.gen(function* () {
        const githubError = yield* resolveTrustedPublisherIdentity(github).pipe(Effect.flip);
        const gitlabError = yield* resolveTrustedPublisherIdentity(gitlab).pipe(Effect.flip);

        expect(githubError).toBeInstanceOf(TrustedPublisherIdentityUnresolved);
        expect(githubError.reason).toBe('not_found_or_private');
        expect(githubError.message).toBe(
          'Repository not found or private; TRUSTED_PUBLISHING_GITHUB_TOKEN must be configured to use trusted publishing with private repositories',
        );
        expect(gitlabError.reason).toBe('not_found_or_private');
        expect(gitlabError.message).toBe(
          'Repository not found or private; TRUSTED_PUBLISHING_GITLAB_TOKEN must be configured to use trusted publishing with private repositories',
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect('keeps the generic message for other provider failures', () => {
    const { layer } = withFetch(() => Response.json({}, { status: 500 }));
    return Effect.gen(function* () {
      const error = yield* resolveTrustedPublisherIdentity(github).pipe(Effect.flip);
      expect(error.reason).toBe('status');
      expect(error.message).toBe('Unable to resolve trusted publisher repository identity');
    }).pipe(Effect.provide(layer));
  });

  it.effect('fails with reason transport when the request cannot be made', () => {
    const { layer } = withFetch(() => {
      throw new TypeError('network down');
    });
    return Effect.gen(function* () {
      const error = yield* resolveTrustedPublisherIdentity(github).pipe(Effect.flip);
      expect(error.reason).toBe('transport');
      expect(error.message).toBe('Unable to resolve trusted publisher repository identity');
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    'never follows a redirect: the request is made once with redirect: manual and a 3xx is a status failure',
    () => {
      // workerd and undici answer `redirect: 'manual'` with the 3xx response itself.
      const { layer, calls } = withFetch(
        () =>
          new Response(null, {
            status: 302,
            headers: { Location: 'https://evil.example.com/steal' },
          }),
      );
      return Effect.gen(function* () {
        const error = yield* resolveTrustedPublisherIdentity(github, {
          githubToken: Redacted.make('ghp_secret'),
        }).pipe(Effect.flip);
        expect(error.reason).toBe('status');
        expect(calls).toHaveLength(1);
        expect(calls[0]?.init.redirect).toBe('manual');
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect('refuses redirects through the real fetch semantics too', () => {
    // A fetch that honours the option against a repository that redirects: `error` rejects
    // (workerd rejects the option itself), `manual` hands back the 3xx, and `follow` (the default)
    // would answer with the redirect target's repository, which must never be accepted.
    const { layer, calls } = withFetch((call) => {
      if (call.init.redirect === 'error') {
        throw new TypeError('redirect mode is set to error');
      }

      if (call.init.redirect === 'manual') {
        return new Response(null, {
          status: 301,
          headers: { Location: 'https://api.github.com/repositories/1' },
        });
      }

      return Response.json({ id: 1, owner: { id: 2 } });
    });
    return Effect.gen(function* () {
      const error = yield* resolveTrustedPublisherIdentity(github, {
        githubToken: Redacted.make('ghp_secret'),
      }).pipe(Effect.flip);
      expect(error.reason).toBe('status');
      expect(calls).toHaveLength(1);
      expect(calls[0]?.init.redirect).toBe('manual');
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([301, 302, 303, 307, 308] as const)(
    'rejects a %i redirect on GitLab without a second request or a forwarded token',
    (status) => {
      const { layer, calls } = withFetch(
        () =>
          new Response(null, { status, headers: { Location: 'https://evil.example.com/steal' } }),
      );
      return Effect.gen(function* () {
        const error = yield* resolveTrustedPublisherIdentity(gitlab, {
          gitlabToken: Redacted.make('glpat_secret'),
        }).pipe(Effect.flip);
        expect(error.reason).toBe('status');
        expect(calls).toHaveLength(1);
        expect(calls[0]?.url).toBe(
          'https://gitlab.com/api/v4/projects/tarlane%2Fplatform%2Fregistry',
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect.each([
    ['malformed JSON', () => new Response('<html>')],
    ['an empty object', () => Response.json({})],
    ['a missing owner', () => Response.json({ id: 1 })],
    ['a zero id', () => Response.json({ id: 0, owner: { id: 2 } })],
    ['a negative id', () => Response.json({ id: -1, owner: { id: 2 } })],
    ['a zero owner id', () => Response.json({ id: 1, owner: { id: 0 } })],
    ['a fractional id', () => Response.json({ id: 1.5, owner: { id: 2 } })],
    [
      'an unsafe integer id',
      () => Response.json({ id: Number.MAX_SAFE_INTEGER + 2, owner: { id: 2 } }),
    ],
    ['a non-numeric string id', () => Response.json({ id: 'abc', owner: { id: 2 } })],
    ['a string id with a leading zero', () => Response.json({ id: '01', owner: { id: 2 } })],
    ['a null owner', () => Response.json({ id: 1, owner: null })],
    ['an array body', () => Response.json([{ id: 1 }])],
  ] as const)('fails with reason invalid_body for %s', ([, answer]) => {
    const { layer } = withFetch(answer);
    return Effect.gen(function* () {
      const error = yield* resolveTrustedPublisherIdentity(github).pipe(Effect.flip);
      expect(error.reason).toBe('invalid_body');
      expect(error.message).toBe('Unable to resolve trusted publisher repository identity');
    }).pipe(Effect.provide(layer));
  });

  it.effect('reads GitLab answers from the namespace key', () => {
    const { layer } = withFetch(() => Response.json({ id: 1, owner: { id: 2 } }));
    return Effect.gen(function* () {
      const error = yield* resolveTrustedPublisherIdentity(gitlab).pipe(Effect.flip);
      expect(error.reason).toBe('invalid_body');
    }).pipe(Effect.provide(layer));
  });

  it.effect('never puts a token in the error', () => {
    const { layer } = withFetch(() => Response.json({}, { status: 500 }));
    return Effect.gen(function* () {
      const error = yield* resolveTrustedPublisherIdentity(github, {
        githubToken: Redacted.make('ghp_secret'),
      }).pipe(Effect.flip);
      const serialized = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(error);
      expect(serialized).not.toContain('ghp_secret');
      expect(error.message).not.toContain('ghp_secret');
    }).pipe(Effect.provide(layer));
  });
});
