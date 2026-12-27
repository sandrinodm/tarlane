/**
 * Builds the static OpenAPI document shell for the Docker registry Worker.
 */
export function createOpenApiDocumentation(serverUrl: string) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Tarlane Docker Registry API',
      description: 'Docker Distribution and OCI endpoints of a Tarlane registry.',
      version: '0.1.0',
    },
    servers: [
      {
        url: serverUrl,
      },
    ],
    components: {
      securitySchemes: {
        DockerBearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'Docker bearer token',
        },
      },
      schemas: {
        DockerErrorResponse: {
          type: 'object',
          required: ['errors'],
          properties: {
            errors: {
              type: 'array',
              items: {
                type: 'object',
                required: ['code', 'message'],
                properties: {
                  code: { type: 'string' },
                  message: { type: 'string' },
                  detail: {},
                },
              },
            },
          },
        },
      },
    },
  };
}
