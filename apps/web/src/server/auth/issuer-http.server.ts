import type { CustomFetchOptions } from 'oauth4webapi';

import { PublicFetch, PublicFetchError, UnsafeUrlError } from '@tarlane/net/effect';
import { Cause, Context, Effect, Layer, Option } from 'effect';

import type { WebSettings } from '../runtime/config.server.ts';

import { WebConfig } from '../runtime/config.server.ts';
import { normalizeOktaIssuer } from './oidc-providers.server.ts';

/**
 * Failures of a trusted issuer request: the URL was refused or the request failed.
 */
export type IssuerRequestError = UnsafeUrlError | PublicFetchError;

/**
 * The `fetch` shape `oauth4webapi` accepts under its `customFetch` option.
 */
export type OAuthFetch = (
  url: string,
  options: CustomFetchOptions<string, BodyInit | undefined>,
) => Promise<Response>;

/**
 * Outbound requests to identity providers whose URLs come from deployment configuration or from
 * provider metadata: Okta and Auth0 discovery, token, userinfo and JWKS endpoints.
 *
 * Requests are limited to HTTPS on operator-configured issuer hosts, without userinfo or a
 * non-default port. These hosts are trusted deployment settings, so they do not depend on a
 * DNS-over-HTTPS resolver. Metadata endpoints are additionally checked against their own issuer by
 * `OidcDiscovery`. Redirects are never followed; callers reject every 3xx response. The existing
 * raw fetch transport adds no tracing headers.
 */
export class IssuerHttp extends Context.Service<
  IssuerHttp,
  {
    /**
     * Makes one trusted issuer request. The answer is whatever the host sent first, including a
     * 3xx; it is never followed.
     */
    readonly request: (
      url: URL | string,
      init?: RequestInit,
    ) => Effect.Effect<Response, IssuerRequestError>;

    /**
     * Returns a `fetch` for the `customFetch` option of `oauth4webapi`, so the library's own
     * requests go through the same host restriction. It runs in the context of the calling effect
     * and stops when the request's `signal` aborts.
     */
    readonly oauthFetch: Effect.Effect<OAuthFetch>;
  }
>()('@tarlane/web/IssuerHttp') {
  /**
   * The transport the dashboard runs with: restricted to the issuers of {@link trustedIssuers} for
   * the deployment configuration.
   */
  static readonly layerFromConfig: Layer.Layer<IssuerHttp, never, WebConfig> = Layer.unwrap(
    Effect.gen(function* () {
      return IssuerHttp.layer(trustedIssuers(yield* WebConfig));
    }),
  );

  /**
   * Builds a transport restricted to the given deployment-configured issuers. Invalid issuer
   * settings contribute no allowed host. Building performs no I/O.
   */
  static layer(issuers: ReadonlyArray<string>): Layer.Layer<IssuerHttp> {
    return Layer.sync(IssuerHttp, () => {
      const hosts = new Set(
        issuers.flatMap((issuer) => {
          try {
            const url = new URL(issuer);
            return isTrustedIssuerUrl(url, url.host) ? [url.host.toLowerCase()] : [];
          } catch {
            return [];
          }
        }),
      );
      const request = Effect.fn('IssuerHttp.request')(function* (
        input: URL | string,
        init: RequestInit = {},
      ) {
        const url = yield* Effect.try({
          try: () => new URL(input),
          catch: () => new PublicFetchError({ origin: '', cause: new TypeError('Invalid URL') }),
        });
        if (!isTrustedIssuerUrl(url, url.host) || !hosts.has(url.host.toLowerCase())) {
          return yield* new UnsafeUrlError({
            reason: url.protocol !== 'https:' ? 'non_https' : 'non_public_host',
            message: 'URL is not on a configured HTTPS issuer host',
          });
        }

        // Origin only: discovery and token URLs can carry paths worth keeping out of traces.
        yield* Effect.annotateCurrentSpan('origin', url.origin);

        // Raw fetch does not inject trace headers; keep this transport free of HttpClient
        // propagation.
        const fetch = yield* PublicFetch;
        return yield* Effect.tryPromise({
          try: (signal) =>
            fetch(url, {
              ...init,
              redirect: 'manual',
              signal:
                init.signal === undefined || init.signal === null
                  ? signal
                  : AbortSignal.any([init.signal, signal]),
            }),
          catch: (cause) => new PublicFetchError({ origin: url.origin, cause }),
        });
      });
      return IssuerHttp.of({
        request,
        oauthFetch: Effect.gen(function* () {
          const context = yield* Effect.context();

          return async (url, options) => {
            const { body, headers, method, signal } = options;
            const requestInit: RequestInit = { headers, method };
            if (body !== undefined) {
              requestInit.body = body;
            }

            if (signal !== undefined) {
              requestInit.signal = signal;
            }

            const exit = await Effect.runPromiseExitWith(context)(
              request(url, requestInit),
              signal === undefined ? undefined : { signal },
            );
            if (exit._tag === 'Success') {
              return exit.value;
            }

            throw Cause.squash(exit.cause);
          };
        }),
      });
    });
  }
}

/**
 * The issuers whose hosts `IssuerHttp` trusts for a deployment: the Okta and Auth0 sign-in issuers
 * when those providers are configured, and the Okta Universal Logout org issuer when it is set,
 * since it can live on another host than `OKTA_ISSUER` (an Okta custom domain or custom
 * authorization server).
 */
function trustedIssuers(settings: WebSettings): ReadonlyArray<string> {
  const providers = [settings.okta, settings.auth0].flatMap((provider) =>
    Option.isSome(provider) ? [provider.value.issuer] : [],
  );
  const logoutIssuer = Option.flatMapNullishOr(
    settings.idpLogout.oktaUniversalLogoutIssuer,
    normalizeOktaIssuer,
  );
  return Option.isSome(logoutIssuer) ? [...providers, logoutIssuer.value] : providers;
}

/**
 * Accepts only HTTPS URLs on the exact issuer host, without credentials or a non-default port.
 * Private addresses are permitted for operator-owned hosts.
 */
export function isTrustedIssuerUrl(url: URL, issuerHost: string): boolean {
  return (
    url.protocol === 'https:' &&
    url.username === '' &&
    url.password === '' &&
    url.port === '' &&
    url.host.toLowerCase() === issuerHost.toLowerCase()
  );
}
