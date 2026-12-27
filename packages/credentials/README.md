# @tarlane/credentials

Helpers that generate, hash and mask registry tokens and parse HTTP
`Authorization` headers, shared by the dashboard and both registries.

```ts
import { extractBearerToken, maskTokenSecret } from '@tarlane/credentials';

const token = extractBearerToken('Bearer npm_example_only');
if (token) console.log(maskTokenSecret(token));
// npm_ex...only
```

## Choose the entry point

Use [the parser helpers](src/index.ts) to read a header. `extractBearerToken`
returns a string or `null`. `extractBasicCredentials` returns a username and
password or `null`. The registry still has to verify the credential and its grants.

In Worker code, import `generateTokenSecret` and `hashTokenSecret` from
[`@tarlane/credentials/effect`](src/effect.ts). They use the shared `Ids` and
`Hashing` services from [`@tarlane/crypto`](../crypto/README.md).

| Prefix | Credential                        |
| ------ | --------------------------------- |
| `npm_` | npm registry token                |
| `dck_` | Docker credential                 |
| `dbr_` | Short-lived Docker bearer session |

Store the SHA-256 hash for verification. `tokenPrefixForSecret` takes the
first 12 characters for lookup. A prefix alone cannot authenticate a request.
Show the full secret only on creation and use the mask in later views.
