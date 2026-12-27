/**
 * Minimal OpenAPI 3.1 schema fragment used in Docker registry path definitions.
 */
type OpenApiSchema =
  | { type: 'object'; additionalProperties?: boolean }
  | { type: 'string'; format?: 'binary' }
  | { type: 'integer'; minimum?: number }
  | { type: 'array'; items: { type: 'string' } }
  | { $ref: string };

/**
 * Media-type content entry holding an OpenAPI schema.
 */
type OpenApiMediaType = {
  /**
   * Schema describing the media type payload.
   */
  schema: OpenApiSchema;
};

/**
 * OpenAPI response object for a status code.
 */
export type OpenApiResponse = {
  /**
   * Human-readable description of the response.
   */
  description: string;

  /**
   * Optional media-type map for responses carrying a body.
   */
  content?: Record<string, OpenApiMediaType>;
};

/**
 * OpenAPI parameter object or shared parameter reference.
 */
export type OpenApiParameter =
  | {
      name: string;
      in: 'path' | 'query' | 'header';
      required: boolean;
      description: string;
      schema: OpenApiSchema;
      style?: 'form';
      explode?: boolean;
    }
  | { $ref: string };

/**
 * OpenAPI request body object.
 */
export type OpenApiRequestBody = {
  /**
   * Whether the request body is required.
   */
  required: boolean;

  /**
   * Human-readable description of the request body.
   */
  description: string;

  /**
   * Accepted request media types and schemas.
   */
  content: Record<string, OpenApiMediaType>;
};

/**
 * OpenAPI operation object for a Docker Distribution endpoint.
 */
export type OpenApiOperation = {
  /**
   * Stable operation identifier.
   */
  operationId: string;

  /**
   * Short operation summary.
   */
  summary: string;

  /**
   * OpenAPI grouping tags.
   */
  tags: Array<string>;

  /**
   * Security requirements for the operation.
   */
  security: Array<Record<string, Array<string>>>;

  /**
   * Optional query, header, or path parameters.
   */
  parameters?: Array<OpenApiParameter>;

  /**
   * Optional request body description.
   */
  requestBody?: OpenApiRequestBody;

  /**
   * Map of HTTP status codes to response objects.
   */
  responses: Record<number, OpenApiResponse>;
};

/**
 * Inputs for constructing one Docker Distribution OpenAPI operation.
 */
export type OperationSpec = {
  /**
   * Stable operation identifier.
   */
  operationId: string;

  /**
   * OpenAPI grouping tag.
   */
  tag: string;

  /**
   * Short operation summary.
   */
  summary: string;

  /**
   * Map of HTTP status codes to response objects.
   */
  responses: Record<number, OpenApiResponse>;

  /**
   * Optional parameters accepted by the operation.
   */
  parameters?: Array<OpenApiParameter>;

  /**
   * Optional request body definition.
   */
  requestBody?: OpenApiRequestBody;
};

/**
 * Builds a compact OpenAPI operation object for Docker Distribution routes.
 */
export function operation(spec: OperationSpec): OpenApiOperation {
  const result: OpenApiOperation = {
    operationId: spec.operationId,
    summary: spec.summary,
    tags: [spec.tag],
    security: [{ DockerBearerAuth: [] }],
    responses: spec.responses,
  };
  if (spec.parameters !== undefined && spec.parameters.length > 0) {
    result.parameters = spec.parameters;
  }

  if (spec.requestBody !== undefined) {
    result.requestBody = spec.requestBody;
  }

  return result;
}

/**
 * Documents an optional query parameter.
 */
export function queryParameter(
  name: string,
  description: string,
  repeated = false,
  required = false,
): OpenApiParameter {
  const parameter: OpenApiParameter = {
    name,
    in: 'query',
    required,
    description,
    schema: repeated ? { type: 'array', items: { type: 'string' } } : { type: 'string' },
  };
  if (repeated) {
    parameter.style = 'form';
    parameter.explode = true;
  }

  return parameter;
}

/**
 * Documents the `n` page size query parameter.
 */
export function paginationNumber(): OpenApiParameter {
  return {
    name: 'n',
    in: 'query',
    required: false,
    description: 'Most entries to return, at most 1000; `0` returns an empty page.',
    schema: { type: 'integer', minimum: 0 },
  };
}

/**
 * Documents an optional request header.
 */
export function headerParameter(name: string, description: string): OpenApiParameter {
  return { name, in: 'header', required: false, description, schema: { type: 'string' } };
}

/**
 * Documents a binary request body.
 */
export function binaryBody(description: string, required = true): OpenApiRequestBody {
  return {
    required,
    description,
    content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
  };
}

/**
 * References a shared OpenAPI parameter.
 */
export function parameterRef(name: string): OpenApiParameter {
  return { $ref: `#/components/parameters/${name}` };
}

/**
 * Documents a JSON response body.
 */
export function jsonResponse(description: string): OpenApiResponse {
  return {
    description,
    content: {
      'application/json': {
        schema: { type: 'object' },
      },
    },
  };
}

/**
 * Documents a response that carries a manifest in one of the given media types.
 */
export function manifestResponse(
  description: string,
  mediaTypes: ReadonlyArray<string>,
): OpenApiResponse {
  return { description, content: manifestContent(mediaTypes) };
}

/**
 * Builds the content map of a manifest body, one object schema per media type.
 */
export function manifestContent(
  mediaTypes: ReadonlyArray<string>,
): Record<string, OpenApiMediaType> {
  return Object.fromEntries(
    mediaTypes.map((mediaType) => [mediaType, { schema: { type: 'object' } }]),
  );
}

/**
 * Documents a binary response body.
 */
export function binaryResponse(description: string): OpenApiResponse {
  return {
    description,
    content: {
      'application/octet-stream': {
        schema: { type: 'string', format: 'binary' },
      },
    },
  };
}

/**
 * Documents a response with no body.
 */
export function emptyResponse(description: string): OpenApiResponse {
  return { description };
}

/**
 * Documents a Docker error response.
 */
export function errorResponse(description: string): OpenApiResponse {
  return {
    description,
    content: {
      'application/json': {
        schema: { $ref: '#/components/schemas/DockerErrorResponse' },
      },
    },
  };
}
