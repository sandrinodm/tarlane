# Docker Client Smoke Checklist

Use this checklist to validate the registry with real Docker or ORAS clients after the Worker is running locally or deployed.

## Prerequisites

- Docker CLI or ORAS CLI installed.
- Docker registry Worker reachable at `DOCKER_REGISTRY`.
- Dashboard-created Docker credential stored in `TARLANE_DOCKER_PASSWORD`.
- Local D1 migrations applied to the target environment.

```bash
export DOCKER_REGISTRY=docker.example.com
export TARLANE_DOCKER_PASSWORD=...
```

## Docker CLI

```bash
echo "$TARLANE_DOCKER_PASSWORD" | docker login "$DOCKER_REGISTRY" --username tarlane --password-stdin
docker pull busybox:latest
docker tag busybox:latest "$DOCKER_REGISTRY/team/busybox:smoke"
docker push "$DOCKER_REGISTRY/team/busybox:smoke"
docker pull "$DOCKER_REGISTRY/team/busybox:smoke"
docker manifest inspect "$DOCKER_REGISTRY/team/busybox:smoke"
docker buildx imagetools inspect "$DOCKER_REGISTRY/team/busybox:smoke"
```

Expected result:

- `docker login` succeeds through `/v2/token`.
- Push starts an upload session, commits blobs, and stores a manifest.
- Pull returns the pushed manifest and linked blobs.
- Dashboard Docker Images shows `team/busybox` with at least one tag, manifest, and blob.

## ORAS CLI

```bash
printf 'hello tarlane\n' > /tmp/tarlane-smoke.txt
oras login "$DOCKER_REGISTRY" --username tarlane --password "$TARLANE_DOCKER_PASSWORD"
oras push "$DOCKER_REGISTRY/team/oras-smoke:latest" /tmp/tarlane-smoke.txt:text/plain
oras manifest fetch "$DOCKER_REGISTRY/team/oras-smoke:latest"
oras pull "$DOCKER_REGISTRY/team/oras-smoke:latest" -o /tmp/tarlane-oras-pull
```

Expected result:

- ORAS can exchange a credential for a Docker bearer token.
- The pushed artifact creates a manifest and linked blob.
- Pull writes `/tmp/tarlane-oras-pull/tarlane-smoke.txt` with the original contents.

## Delete Check

Only run this section when `DOCKER_ENABLE_DELETE=true` and the credential has `delete` scope.

```bash
DIGEST="$(docker manifest inspect --verbose "$DOCKER_REGISTRY/team/busybox:smoke" | jq -r '.Descriptor.digest')"
curl -fsSI -H "Authorization: Bearer $DOCKER_BEARER_TOKEN" \
  "https://$DOCKER_REGISTRY/v2/team/busybox/manifests/$DIGEST"
curl -fsS -X DELETE -H "Authorization: Bearer $DOCKER_BEARER_TOKEN" \
  "https://$DOCKER_REGISTRY/v2/team/busybox/manifests/$DIGEST"
```

Expected result:

- The delete returns `202`.
- Subsequent manifest reads return `MANIFEST_UNKNOWN`.
- Dashboard audit logs include the Docker credential and manifest activity.

## Notes

The current Worker test suite covers route semantics with Miniflare-style Worker tests. This smoke checklist is the additional end-to-end client validation because Docker and ORAS exercise client retry, auth challenge, upload, digest, and media-type behavior that unit tests cannot fully model.

## Automated Suite

Run the Docker CLI tests against a local Worker from the repository root:

```bash
pnpm --filter @tarlane/docker-registry test:e2e docker-cli
```

Set `DOCKER_LARGE_LAYER_MB=750` to include a random layer of that size.
