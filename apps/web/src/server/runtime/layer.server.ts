import type { HttpClient } from 'effect/http';

import { Hashing, Ids } from '@tarlane/crypto';
import { Database } from '@tarlane/db/d1';
import { workerLogger } from '@tarlane/logger';
import { layerHttpClient } from '@tarlane/net/client';
import { ObjectStorage } from '@tarlane/storage';
import { Layer, ManagedRuntime } from 'effect';

import type { Env } from '../env.server.ts';

import { IssuerHttp } from '../auth/issuer-http.server.ts';
import { Jwks } from '../auth/logout-token.server.ts';
import { OidcDiscovery } from '../auth/oidc-discovery.server.ts';
import { Session } from '../auth/session.server.ts';
import { getEnv } from '../env.server.ts';
import { AuditLogs } from '../services/audit-logs.service.ts';
import { DockerGrants } from '../services/docker-repository-grants.service.ts';
import { IdpLogout } from '../services/idp-logout.service.ts';
import { PublishGrants } from '../services/publish-grants.service.ts';
import { Sessions } from '../services/sessions.service.ts';
import { Users } from '../services/users.service.ts';
import { WebConfig } from './config.server.ts';
import { CurrentUser } from './current-user.server.ts';
import { Cookies, CurrentRequest, ResponseHeaders } from './request.server.ts';

/**
 * Services every dashboard server effect can depend on.
 */
export type WebServices =
  | Database
  | ObjectStorage
  | Hashing
  | Ids
  | WebConfig
  | CurrentRequest
  | Cookies
  | ResponseHeaders
  | Session
  | Sessions
  | CurrentUser
  | AuditLogs
  | DockerGrants
  | PublishGrants
  | Users
  | IdpLogout
  | IssuerHttp
  | HttpClient.HttpClient
  | OidcDiscovery
  | Jwks;

/**
 * Builds every dashboard service from a raw environment.
 *
 * Building does no I/O and reads nothing from the request: bindings become services, and request
 * data is resolved when an effect asks for it. That makes it safe to build on the first request for
 * everyone.
 */
export function makeWebLayer(env: Env): Layer.Layer<WebServices> {
  const base = Layer.mergeAll(
    Database.layer(env.DB),
    ObjectStorage.layer(env.BUCKET),
    Hashing.layer,
    Ids.layer,
    layerHttpClient,
    WebConfig.layerFromEnv(env),
    CurrentRequest.layer,
    Cookies.layer,
    ResponseHeaders.layer,
  );
  // Only deployment-configured hosts are trusted (`trustedIssuers`). Web user URLs
  // never use this client.
  const issuerServices = Layer.mergeAll(OidcDiscovery.layer, Jwks.layer).pipe(
    Layer.provideMerge(IssuerHttp.layerFromConfig),
  );
  // Session, Sessions and AuditLogs are built on the base services, which
  // stay available to effects as well; CurrentUser is built on top of those.
  return CurrentUser.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Session.layer,
        Sessions.layer,
        AuditLogs.layer,
        DockerGrants.layer,
        PublishGrants.layer,
        Users.layer,
        IdpLogout.layer,
        issuerServices,
      ),
    ),
    Layer.provideMerge(base),
    Layer.provideMerge(workerLogger('@tarlane/web', env.LOG_LEVEL)),
  );
}

/**
 * The process-wide runtime, created lazily so importing a server module never reads the Worker
 * environment (specs alias `cloudflare:workers` to `{}`).
 */
let runtime: ManagedRuntime.ManagedRuntime<WebServices, never> | undefined;

/**
 * Returns the dashboard runtime, building it from `getEnv()` on first use.
 */
export function webRuntime(): ManagedRuntime.ManagedRuntime<WebServices, never> {
  runtime ??= ManagedRuntime.make(makeWebLayer(getEnv()));
  return runtime;
}
