import { describe, expect, it } from 'vite-plus/test';

import { sanitizeErrorCause } from './error-cause.server.ts';

/**
 * Builds an error shaped like an Effect SQL query error that quotes its parameters.
 */
function queryError(cause?: Error): Error {
  const error = new Error(
    'Failed query: select * from users where email = ? params: ada@example.com',
    { cause },
  );
  error.name = 'SqlError';

  return Object.assign(error, {
    query: 'select * from users where email = ?',
    params: ['ada@example.com'],
  });
}

describe('sanitizeErrorCause', () => {
  it('keeps the name, code and a short message of ordinary errors', () => {
    const error = Object.assign(new Error('x'.repeat(300)), { code: 'ERR_X' });
    const cause = sanitizeErrorCause(error);
    expect(cause).toMatchObject({ name: 'Error', code: 'ERR_X' });
    expect(cause.message).toHaveLength(200);
  });

  it('replaces the message of an Effect SQL query error and takes the code from its cause', () => {
    const cause = sanitizeErrorCause(
      queryError(
        Object.assign(new Error('D1_ERROR ada@example.com'), { code: 'SQLITE_CONSTRAINT' }),
      ),
    );
    expect(cause).toEqual({
      name: 'SqlError',
      code: 'SQLITE_CONSTRAINT',
      message: 'database query failed',
    });
    expect(JSON.stringify(cause)).not.toContain('ada@example.com');
  });

  it('recognizes query errors by their query and params properties', () => {
    const error = Object.assign(new Error('boom ada@example.com'), {
      query: 'select 1',
      params: ['ada@example.com'],
    });
    expect(sanitizeErrorCause(error)).toEqual({
      name: 'Error',
      code: null,
      message: 'database query failed',
    });
  });

  it('finds a query error wrapped in another error', () => {
    const cause = sanitizeErrorCause(new Error('wrapper ada@example.com', { cause: queryError() }));
    expect(cause).toEqual({
      name: 'SqlError',
      code: null,
      message: 'database query failed',
    });
  });

  it('describes non-error values without their content', () => {
    expect(sanitizeErrorCause('secret')).toEqual({
      name: 'string',
      code: null,
      message: 'non-error value thrown',
    });
  });
});
