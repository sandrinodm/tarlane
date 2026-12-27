import { Layer } from 'effect';
import { HttpApiMiddleware, HttpApiSecurity } from 'effect/http-api';

/**
 * Bearer-token security scheme of the registry API.
 *
 * It exists for the API definition: the generated OpenAPI document lists the `bearerAuth` scheme
 * and a security requirement on every operation. Tokens are checked by the edge middleware
 * (`RegistryEdge`), which also exempts the OIDC exchange routes, so this middleware lets every
 * request through.
 */
export class RegistryAuth extends HttpApiMiddleware.Service<RegistryAuth>()(
  '@tarlane/npm-registry/RegistryAuth',
  {
    security: { bearerAuth: HttpApiSecurity.bearer },
  },
) {}

/**
 * Pass-through implementation of `RegistryAuth`.
 */
export const RegistryAuthLive = Layer.succeed(RegistryAuth)({ bearerAuth: (effect) => effect });
