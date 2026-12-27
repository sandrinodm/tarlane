# Test a Docker push

This [Node.js server](src/server.js) echoes the request path in JSON.
Run it locally first, then push the same image to Tarlane.

## Build and run

From the repository root, build the [image](Dockerfile) and forward a local
port to the container's port 8080.

```sh
image=tarlane-example/hello-registry:latest
docker build -t "$image" examples/docker-image
docker run --rm --init -p 127.0.0.1:18106:8080 "$image"
```

In another terminal, run `curl -fsS http://127.0.0.1:18106/health`.
The response includes the path you requested.

```json
{
  "name": "tarlane-example-docker-image",
  "path": "/health",
  "ok": true
}
```

## Push and pull

Stop the foreground container with Ctrl+C. In the original shell, set
`DOCKER_REGISTRY` to the Docker host and optional port, without `https://`.
Set `TARLANE_DOCKER_PASSWORD` to a dashboard credential with pull and push
access to `tarlane-example/hello-registry`.

```sh
printf '%s\n' "$TARLANE_DOCKER_PASSWORD" | docker login "$DOCKER_REGISTRY" --username tarlane --password-stdin
docker tag "$image" "$DOCKER_REGISTRY/$image"
docker push "$DOCKER_REGISTRY/$image"
docker image rm "$image" "$DOCKER_REGISTRY/$image"
docker pull "$DOCKER_REGISTRY/$image"
```

Removing the local tags first makes the pull fetch the image from the registry.
Compare the digest reported by push and pull. For a denied push, check the
[credential and repository grants](../../apps/docker-registry/README.md#authorization).
