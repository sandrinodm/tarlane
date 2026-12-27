# @tarlane/docker-registry

This Worker serves Docker Distribution v2 and OCI clients. D1 stores repository
metadata, upload state and credentials. R2 holds blobs and manifests.

## Check a running registry

Start the [local stack](../../README.md#local-development). Set `DOCKER_REGISTRY`
to the printed Docker host and port. Use `https` for a deployed registry.

```sh
curl -i "http://$DOCKER_REGISTRY/v2/"
```

An unauthenticated `401` with a `WWW-Authenticate` challenge is the expected
first step. Docker follows the challenge to `/v2/token`. To exercise a full
push and pull, use the [example image](../../examples/docker-image/README.md).

## Authorization

| Result                                       | What to check                                                                                                           |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `401 UNAUTHORIZED` with `insufficient_scope` | The credential can obtain the required scope. Request a bearer token with the scopes in the challenge.                  |
| `403 DENIED`                                 | Check both the credential grants and the owner's current role. Retrying the same exchange cannot supply missing access. |
| `202` on a cross-repository mount            | The registry started an upload. Check `from` and pull access to the source before assuming a mount succeeded.           |
| `404 BLOB_UPLOAD_UNKNOWN`                    | Check the upload UUID and the credential that opened it. An administrator-owned credential can manage any session.      |

Uploads and manifest writes need pull and push access. Access is checked again
after the body arrives, so a push fails if its credential was revoked meanwhile.
A bearer token that only expires during a long upload doesn't fail it.

Deleting a blob, tag or manifest needs a delete grant and
`DOCKER_ENABLE_DELETE=true`. Deleting a manifest that a multi-platform image
still names returns `409 DENIED`. Delete the image index first. Cancelling an
unfinished upload is a separate operation.

A member needs a maintainer or owner grant on the repository or its namespace.
The namespace `team` covers `team/api/backend` and new repositories under `team/`.
It excludes a repository named exactly `team`. Grants are checked on each
request, including requests using an existing bearer token. Ownerless
credentials cannot push or delete.

`DOCKER_REQUIRE_AUTH=false` permits anonymous pulls. Writes and catalog access
still require credentials. Refresh tokens and offline access are unsupported.

## Protocol scope

[The HTTP handler](src/app.ts) and [request scope resolver](src/auth/request-scopes.ts)
use the same [raw path matchers](src/routes/path.ts) for dispatch and
authorization, including nested repository paths. A `%` in a `/v2/` path returns
`404`. See the [OpenAPI document](reference/docker-registry-api.openapi.json)
for request and response schemas.

| Method                         | Path                                         | Purpose                                                                                                              |
| ------------------------------ | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `GET`, `HEAD`                  | `/v2/`                                       | Check the API version and obtain an auth challenge.                                                                  |
| `GET`, `POST`                  | `/v2/token`                                  | Exchange a credential for a bearer token with Basic auth (`GET`) or OAuth2 `grant_type=password` form (`POST`).      |
| `POST`                         | `/v2/<name>/blobs/uploads/`                  | Start a resumable blob upload or mount an existing blob with `mount` and `from`.                                     |
| `GET`, `HEAD`                  | `/v2/<name>/blobs/uploads/<uuid>`            | Read upload status and current byte range.                                                                           |
| `PATCH`                        | `/v2/<name>/blobs/uploads/<uuid>`            | Append upload bytes.                                                                                                 |
| `PUT`                          | `/v2/<name>/blobs/uploads/<uuid>?digest=...` | Commit upload bytes as a content-addressed blob.                                                                     |
| `DELETE`                       | `/v2/<name>/blobs/uploads/<uuid>`            | Cancel an upload.                                                                                                    |
| `GET`, `HEAD`, `DELETE`        | `/v2/<name>/blobs/<digest>`                  | Read repository-linked blobs (`Range` supported, `206`). `DELETE` needs the delete grant and `DOCKER_ENABLE_DELETE`. |
| `PUT`, `GET`, `HEAD`, `DELETE` | `/v2/<name>/manifests/<reference>`           | Store, fetch, check, and optionally delete manifests or tags.                                                        |
| `GET`                          | `/v2/<name>/tags/list`                       | List repository tags (at most 1000 per page, `Link` header for the next).                                            |
| `GET`, `HEAD`                  | `/v2/_catalog`                               | List up to 1,000 repositories per page with administrator-owned credentials.                                         |
| `GET`                          | `/v2/<name>/referrers/<digest>`              | List up to 1,000 referrers per page. Filter by `artifactType` and paginate with `n` and `last`.                      |

OCI artifacts can refer to an image through its subject digest. Foreign
layers declared with `urls` are accepted without fetching them. Docker
schema 1 manifests return `400 MANIFEST_INVALID`.

## Upload limits and retries

Check the [zone request limit](https://sandrinodm.github.io/tarlane/docker/registry/#large-layers)
when a large layer fails. A single request can hit the zone limit even when
the assembled blob fits `MAX_BLOB_BYTES`. Use a chunking client such as
`regctl` with `--blob-max` and `--blob-chunk` in that case.

| Limit                                                      | Response or recovery                                        |
| ---------------------------------------------------------- | ----------------------------------------------------------- |
| `MAX_MANIFEST_BYTES`, 4 MiB by default                     | `413`                                                       |
| `MAX_BLOB_BYTES`, 5 GiB by default                         | `413`                                                       |
| 1,024 descriptors per manifest                             | `400 MANIFEST_INVALID`                                      |
| 50 `tag` parameters per manifest push                      | `414`                                                       |
| 64 unfinished uploads per credential                       | `429 TOOMANYREQUESTS`                                       |
| 24 hours to finish an upload session                       | `404 BLOB_UPLOAD_UNKNOWN`. Start a new upload               |
| 4,000 chunks or roughly 1.5 MB of chunk records per upload | `400 BLOB_UPLOAD_INVALID`                                   |
| Six hours to write an upload request body                  | `400 BLOB_UPLOAD_INVALID` when the writer deadline expires  |
| Ten minutes for a manifest object write                    | Retry `503 UNAVAILABLE` after the interval in `Retry-After` |

Committing reads every chunk from R2 twice. On the Workers Free plan, which
allows 1,000 requests to Cloudflare services per invocation, keep an upload under
about 450 chunks.

Bearer tokens last `DOCKER_BEARER_TTL_SECONDS`, 900 by default. A credential can
hold 2,000 live tokens. Issuing more ends the oldest.

[Blob uploads](src/storage/uploads/index.ts) accept chunks without `Content-Length`.
If a blob commit reaches its six-hour deadline or cleanup retires its object,
the Worker retries once using the frozen chunks. After a `503`, repeat the
same `PUT` with the original digest and either the same final chunk or no body.
A different digest or a nonempty body of a different length returns `416`.

Replaying a successful commit returns `201` while the repository still links
the blob. Once the link is gone the same request returns `404 BLOB_UPLOAD_UNKNOWN`.

## Test a change

Run commands from the repository root.

```sh
pnpm --filter @tarlane/docker-registry test
```

| Check                                            | Command                                                                                |
| ------------------------------------------------ | -------------------------------------------------------------------------------------- |
| Push, pull and run images with Docker and Buildx | `pnpm --filter @tarlane/docker-registry test:e2e docker-cli`                           |
| Include a 750 MB random layer                    | `DOCKER_LARGE_LAYER_MB=750 pnpm --filter @tarlane/docker-registry test:e2e docker-cli` |
| Run OCI distribution conformance                 | `pnpm --filter @tarlane/docker-registry test:e2e oci-conformance`                      |
| Update both OpenAPI files after changing a route | `pnpm openapi:generate`                                                                |

The [end-to-end tests](e2e/registry.ts) start the Worker on a free port with
empty local storage. The Docker tests need a running Docker daemon with Buildx.
The conformance test builds the pinned suite with Go and writes its reports to
`conformance-report/`. The [CI workflow](../../.github/workflows/oci-conformance.yml)
runs it on every pull request. To check a deployed registry with Docker or ORAS,
follow the [manual checklist](src/test/docker-client-smoke.md).
