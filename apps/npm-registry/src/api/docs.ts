import type { JsonObject } from '@tarlane/npm';

import { OpenApi } from 'effect/http-api';

/**
 * Details of one generated parameter that its schema cannot carry.
 */
type ParameterDocs = {
  /**
   * Description shown next to the parameter.
   */
  readonly description?: string;

  /**
   * Replaces the generated schema. Used where the endpoint reads a plain string and validates it
   * itself, but clients should see the accepted range.
   */
  readonly schema?: JsonObject;
};

/**
 * What an endpoint documents beyond its schemas.
 */
export type OperationDocs = {
  /**
   * Summary of what the operation does.
   */
  readonly description: string;

  /**
   * Description of every response the endpoint declares, by status. A declared status without an
   * entry, or an entry for a status that is not declared, fails document generation, so the two
   * lists cannot drift apart.
   */
  readonly responses: Readonly<Record<number, string>>;

  /**
   * Statuses the framework adds on its own (an endpoint without a success schema is documented as
   * `204`) that the endpoint never answers with.
   */
  readonly omit?: ReadonlyArray<number>;

  /**
   * Description of the request body.
   */
  readonly requestBody?: string;

  /**
   * Parameter details, keyed by `in:name` such as `query:size`.
   */
  readonly parameters?: Readonly<Record<string, ParameterDocs>>;
};

/**
 * Generated OpenAPI request body augmented with an optional operation-level description.
 */
type DocumentedRequestBody = OpenApi.OpenAPISpecRequestBody & {
  readonly description?: string;
};

/**
 * Generated OpenAPI operation object augmented with the documented request body description.
 */
type DocumentedOperation = Omit<OpenApi.OpenAPISpecOperation, 'requestBody'> & {
  requestBody?: DocumentedRequestBody;
};

/**
 * Type guard narrowing an Effect-generated OpenAPI operation before applying documentation
 * overrides.
 */
function isSpecOperation(value: unknown): value is OpenApi.OpenAPISpecOperation {
  return (
    typeof value === 'object' &&
    value !== null &&
    'operationId' in value &&
    typeof value.operationId === 'string' &&
    'responses' in value &&
    typeof value.responses === 'object' &&
    value.responses !== null &&
    'parameters' in value &&
    Array.isArray(value.parameters)
  );
}

/**
 * Applies operation-level response, request-body, and parameter docs to one generated operation.
 */
function applyOperationDocs(raw: unknown, docs: OperationDocs): DocumentedOperation {
  if (!isSpecOperation(raw)) {
    throw new Error('OpenAPI transform expected a generated operation object');
  }

  const id = raw.operationId;
  const responses = describeResponses(id, docs, raw.responses);
  const requestBody = describeRequestBody(id, docs.requestBody, raw.requestBody);
  const parameters = describeParameters(id, docs.parameters, raw.parameters);
  const updated: DocumentedOperation = {
    ...raw,
    responses,
    parameters,
  };
  if (requestBody !== undefined) {
    updated.requestBody = requestBody;
  }

  return updated;
}

/**
 * The OpenAPI annotations of one endpoint.
 *
 * Response descriptions cannot live on the response schemas: every error status shares one
 * `ErrorResponse` schema, and annotating it per status would make the generator emit one component
 * per annotation. They are applied to the generated operation instead.
 */
export const operationDocs = (docs: OperationDocs) =>
  OpenApi.annotations({
    description: docs.description,
    transform: (operation) => applyOperationDocs(operation, docs),
  });

/**
 * Replaces each generated response with its description, leaving out the omitted statuses. Throws
 * when a declared status has no description or a described status is not declared.
 */
function describeResponses(
  id: string,
  docs: OperationDocs,
  generated: OpenApi.OpenAPISpecResponses,
): OpenApi.OpenAPISpecResponses {
  const omitted = new Set((docs.omit ?? []).map(String));
  const described = new Set(Object.keys(docs.responses));

  const responses: OpenApi.OpenAPISpecResponses = {};
  for (const [status, response] of Object.entries(generated)) {
    if (omitted.has(status)) {
      continue;
    }

    const statusCode = Number(status);
    const description = docs.responses[statusCode];
    if (description === undefined) {
      throw new Error(`${id}: response ${status} is declared but has no description`);
    }

    responses[statusCode] = { ...response, description };
  }

  for (const status of described) {
    if (!(status in generated) || omitted.has(status)) {
      throw new Error(`${id}: response ${status} is described but not declared`);
    }
  }

  return responses;
}

/**
 * Adds the described request body description. Throws when a description is given for a request
 * body the operation does not declare.
 */
function describeRequestBody(
  id: string,
  description: string | undefined,
  requestBody: OpenApi.OpenAPISpecRequestBody | undefined,
): DocumentedRequestBody | undefined {
  if (description === undefined) {
    return requestBody;
  }

  if (requestBody === undefined) {
    throw new Error(`${id}: the request body is described but not declared`);
  }

  return { ...requestBody, description };
}

/**
 * Adds the described descriptions and schemas to the declared parameters. Throws when a described
 * parameter is not declared.
 */
function describeParameters(
  id: string,
  parameterDocs: Readonly<Record<string, ParameterDocs>> | undefined,
  parameters: ReadonlyArray<OpenApi.OpenAPISpecParameter>,
): Array<OpenApi.OpenAPISpecParameter> {
  const known = new Set<string>();
  const described = parameters.map((parameter) => {
    const key = `${parameter.in}:${parameter.name}`;
    known.add(key);
    const details = parameterDocs?.[key];
    if (details === undefined) {
      return parameter;
    }

    const updated: OpenApi.OpenAPISpecParameter = { ...parameter };
    if (details.description !== undefined) {
      updated.description = details.description;
    }

    if (details.schema !== undefined) {
      updated.schema = details.schema;
    }

    return updated;
  });

  for (const key of Object.keys(parameterDocs ?? {})) {
    if (!known.has(key)) {
      throw new Error(`${id}: parameter ${key} is described but not declared`);
    }
  }

  return described;
}
