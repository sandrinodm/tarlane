# hello-registry

Use this unscoped package to check that a Tarlane registry accepts a publish
and serves the resulting tarball to a new consumer.

## Publish and install

Complete the [npm setup](../README.md#set-up-the-npm-examples) first. Run the
commands in the temporary consumer directory. Check the target with a dry run
before publishing version `0.1.0`.

Unscoped packages default to public visibility, and only an administrator can
create a public package. Publish the first release with a token that belongs to
an administrator. Later releases only need publish access to the package.

```sh
npm_config_registry="${NPM_REGISTRY:?Set NPM_REGISTRY}" npm publish "$examples/npm-package" --dry-run
```

Confirm that the dry run names your Tarlane registry before continuing.

```sh
npm_config_registry="${NPM_REGISTRY:?Set NPM_REGISTRY}" npm publish "$examples/npm-package"
npm_config_registry="${NPM_REGISTRY:?Set NPM_REGISTRY}" npm install hello-registry@0.1.0 --no-audit
```

## Verify the installed package

```sh
node --input-type=module -e "import { greet } from 'hello-registry'; console.log(greet('registry'))"
```

The result should be `hello, registry`. To inspect what the registry extracted
from the archive, request the file listing with the same token.

```sh
curl -fsS -H "Authorization: Bearer $TARLANE_NPM_TOKEN" "$NPM_REGISTRY/hello-registry/0.1.0/files"
```

The registry-wide authentication gate also applies to public packages. For an
organization-owned package, use the [scoped example](../npm-package-with-org/README.md).
