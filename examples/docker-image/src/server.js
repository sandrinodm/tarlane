import { createServer } from 'node:http';

/**
 * Bind address for the example HTTP server.
 */
const host = process.env.HOST ?? '0.0.0.0';

/**
 * TCP port for the example HTTP server.
 */
const port = Number.parseInt(process.env.PORT ?? '8080', 10);

/**
 * Minimal HTTP server responding with a JSON health payload.
 */
const server = createServer((request, response) => {
  const payload = {
    name: 'tarlane-example-docker-image',
    path: request.url,
    ok: true,
  };

  response.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
  });
  response.end(`${JSON.stringify(payload, null, 2)}\n`);
});

server.listen(port, host, () => {
  process.stdout.write(`example image listening on http://${host}:${port}\n`);
});
