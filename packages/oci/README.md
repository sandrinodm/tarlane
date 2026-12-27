# @tarlane/oci

Parsers for repository names, tags, digests and OCI or Docker manifests,
shared by the Docker registry and the dashboard.

```ts
import { parseReference, parseRepositoryName } from '@tarlane/oci';

parseRepositoryName('team/api'); // 'team/api'
parseReference('v1'); // { type: 'tag', value: 'v1' }
parseReference('team/api:v1'); // null
```

For `/v2/team/api/manifests/v1`, pass `team/api` and `v1` to the
[parsers](src/references.ts) separately. Repository names must be lowercase.
A manifest reference can be a tag or a [SHA-256 or SHA-512 digest](src/digests.ts).
A malformed value returns `null`.

## Validate a manifest

Worker handlers use `decodeManifestPayload` from [`@tarlane/oci/effect`](src/effect.ts)
to turn a parse failure into `ManifestInvalid` with a machine-readable reason.
See the [accepted media types](src/media-types.ts) and [manifest tests](src/manifests.spec.ts).

[Manifest helpers](src/manifests.ts) distinguish all referenced blobs from
those the registry must store locally. Use `requiredBlobDigests` when checking
a push. Use `subjectDigest` to associate a referrer with its subject.

The [Docker registry](../../apps/docker-registry/README.md) handles repository
permissions, storage and HTTP responses.
