# @tarlane/net

HTTP clients that refuse private network destinations (SSRF protection), and
the IP allowlist checks for registry credentials.

```ts
import { isPublicHostname } from '@tarlane/net';

isPublicHostname('registry.npmjs.org'); // true
isPublicHostname('cache.internal'); // false
```

## Validate a destination

[`isPublicHostname`](src/hostname.ts) checks spelling only. It rejects IP
literals, single-label names, invalid labels and reserved suffixes. A valid name
can still resolve to a private address.

For a URL supplied by an operator or user, provide `layerPublicHttpClient`
from [`@tarlane/net/client`](src/client.ts).
It supplies DNS resolution and the guarded HTTP client. Reserve the plain
`layerHttpClient` for hosts fixed in code. Neither client sets a timeout or
limits the response size, so add both where you make the request. The guarded
client also refuses streamed and form-data request bodies, which it couldn't
resend after a redirect.

[`@tarlane/net/effect`](src/effect.ts) exposes the lower-level `fetchPublicUrl`
effect, `PublicDns`, and `layerPublicHttpClientNoDeps`, the same client without
a DNS resolver. The guard checks HTTPS and all resolved addresses
before connecting, then checks each redirect it follows. Requests carrying
credentials should use manual redirects and reject 3xx responses.

`PublicDns.layerDoh` caches successful lookups for the shortest record TTL,
up to five minutes. A name with no addresses is cached for five minutes.
Failed lookups aren't cached.

## Test requests

- `layerTestHttpClient(handler)` from [`@tarlane/net/test`](src/test/http-client.ts)
  answers requests. `TestHttpClientRef` lists them in the order they were sent.
- `PublicDns.layerStatic` supplies known DNS answers. Unlisted hosts resolve to
  no addresses by default.

See the [request tests](src/effect.spec.ts) for redirect handling and the
[parser tests](src/index.spec.ts) for IPv4, IPv6 and [CIDR allowlists](src/cidr.ts).
