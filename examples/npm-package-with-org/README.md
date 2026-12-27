# @tarlane-example/hello-registry

This package tests publishing under the `@tarlane-example` scope and installing
a private package with a registry token.

## Claim the scope

Ask an administrator to create the `tarlane-example` organization in the
dashboard and grant publish access. Until then, npm reports `403 Forbidden` with
"an active organization is required to publish scoped packages". A read-only token can install the package after
publication if it has access to the package or scope.

## Publish from the temporary consumer

Complete the [npm setup](../README.md#set-up-the-npm-examples) first and stay in the
temporary consumer directory. Check the target with a dry run before publishing.

```sh
npm_config_registry="${NPM_REGISTRY:?Set NPM_REGISTRY}" npm publish "$examples/npm-package-with-org" --dry-run
```

Confirm that the dry run names your Tarlane registry before continuing.

```sh
npm_config_registry="${NPM_REGISTRY:?Set NPM_REGISTRY}" npm publish "$examples/npm-package-with-org" --access restricted
npm_config_registry="${NPM_REGISTRY:?Set NPM_REGISTRY}" npm install @tarlane-example/hello-registry@0.1.0 --no-audit
```

## Check the scoped import

```sh
node --input-type=module -e "import { greet } from '@tarlane-example/hello-registry'; console.log(greet('team'))"
```

The expected greeting is `hello, team`. If npm returns `404`, check the exact
scope, the installed version and the token's read grants. A private package
can appear missing when the token lacks access.
