# Test a Tarlane registry

Use these projects to check a new deployment or the [local stack](../README.md#local-development).
The npm examples publish version `0.1.0`. Choose a test registry where you
can create packages or push images.

| Example                                                           | What it exercises                               | Access needed                                                                                |
| ----------------------------------------------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------- |
| [hello-registry](npm-package/README.md)                           | Publish, install and import an unscoped package | npm read and publish access; an administrator's token for the first release, which is public |
| [@tarlane-example/hello-registry](npm-package-with-org/README.md) | Organization ownership and scoped installs      | A grant covering the scope or package                                                        |
| [HTTP image](docker-image/README.md)                              | Build, run, push and pull                       | Docker pull and push on `tarlane-example/hello-registry`                                     |

## Set up the npm examples

From the repository root, export a dashboard token and the npm URL printed by the
stack, without a trailing slash. npm reads the token from the environment, so a
plain shell variable is not enough. Check the hostname before sending a credential.

```sh
export TARLANE_NPM_TOKEN='<dashboard token>'
export NPM_REGISTRY='<npm URL>'
curl -fsS -H "Authorization: Bearer $TARLANE_NPM_TOKEN" "$NPM_REGISTRY/-/whoami"
```

In Bash or Zsh, create a temporary consumer directory outside the checkout. This keeps the
example install out of the workspace and leaves your global npm settings alone.
The config below stores a literal variable reference. npm reads the secret
from the environment when it runs.

```sh
examples="$PWD/examples"
consumer=$(mktemp -d) && pushd "$consumer" && {
  printf 'registry=%s/\n@tarlane-example:registry=%s/\n//%s/:_authToken=${TARLANE_NPM_TOKEN}\n' \
    "$NPM_REGISTRY" "$NPM_REGISTRY" "${NPM_REGISTRY#*://}" > .npmrc
  printf '{"name":"tarlane-consumer","private":true}\n' > package.json
}
```

Stay in this shell and follow either npm example above. Run `popd` when
finished to return to the repository root. If a version already exists, install the existing one
or choose a fresh version in a separate copy of the package.

## Test without publishing

From the repository root, run `node --test examples/npm-package/src/index.test.js examples/npm-package-with-org/src/index.test.js`.
The [Docker example](docker-image/README.md) also runs locally before you log in.
