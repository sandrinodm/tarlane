import type { Env } from '../env.ts';

/**
 * Environment whose D1 binding records how many parameters each statement binds.
 */
export type D1SpyEnv = {
  /**
   * Environment to run effects with.
   */
  env: Env;

  /**
   * Parameter count of every `bind` call, in call order.
   */
  bindCounts: Array<number>;

  /**
   * SQL and bound values of every `bind` call, in call order.
   */
  binds: Array<{ query: string; values: Array<unknown> }>;
};

/**
 * Callbacks invoked around one wrapped `D1PreparedStatement`.
 */
export type StatementHooks = {
  /**
   * Runs before any statement execution (`first`, `run`, `all`, `raw`).
   */
  readonly before?: () => void | Promise<void>;

  /**
   * Runs after `first`, `run`, `all`, or `raw` resolves.
   */
  readonly after?: (result: unknown) => void | Promise<void>;

  /**
   * Runs when `bind` is called, returning the statement that should represent the bound query.
   */
  readonly onBind?: (bound: D1PreparedStatement, values: Array<unknown>) => D1PreparedStatement;
};

/**
 * Wraps a `D1PreparedStatement` with typed delegation and optional execution hooks.
 */
export function wrapD1Statement(
  statement: D1PreparedStatement,
  hooks: StatementHooks,
): D1PreparedStatement {
  /**
   * Read one named column from the first matching row.
   */
  function first<T = unknown>(colName: string): Promise<T | null>;
  /**
   * Read the first matching row or return null.
   */
  function first<T>(): Promise<T | null>;
  /**
   * Executes `statement.first` wrapped with the configured hooks.
   */
  async function first<T>(colName?: string): Promise<T | null> {
    await hooks.before?.();
    const result =
      colName === undefined ? await statement.first<T>() : await statement.first<T>(colName);
    await hooks.after?.(result);
    return result;
  }

  /**
   * Executes `statement.run` wrapped with the configured hooks.
   */
  async function run<T>(): Promise<D1Result<T>> {
    await hooks.before?.();
    const result = await statement.run<T>();
    await hooks.after?.(result);
    return result;
  }

  /**
   * Executes `statement.all` wrapped with the configured hooks.
   */
  async function all<T>(): Promise<D1Result<T>> {
    await hooks.before?.();
    const result = await statement.all<T>();
    await hooks.after?.(result);
    return result;
  }

  /**
   * Include column names before the raw rows.
   */
  function raw<T = Array<unknown>>(options: {
    columnNames: true;
  }): Promise<[Array<string>, ...Array<T>]>;
  /**
   * Return raw rows without the header.
   */
  function raw<T = Array<unknown>>(options?: { columnNames?: false }): Promise<Array<T>>;
  /**
   * Executes `statement.raw` wrapped with the configured hooks.
   */
  async function raw<T = Array<unknown>>(options?: {
    columnNames?: boolean;
  }): Promise<[Array<string>, ...Array<T>] | Array<T>> {
    await hooks.before?.();
    const result =
      options?.columnNames === true
        ? await statement.raw<T>({ columnNames: true })
        : await statement.raw<T>({ columnNames: false });
    await hooks.after?.(result);
    return result;
  }

  return {
    bind: (...values: Array<unknown>) => {
      const bound = statement.bind(...values);
      return hooks.onBind === undefined ? bound : hooks.onBind(bound, values);
    },
    first,
    run,
    all,
    raw,
  };
}

/**
 * Builds a `D1Database` wrapper that forwards non-overridden methods to `base`.
 */
export function overrideD1(
  base: D1Database,
  overrides: {
    readonly prepare?: D1Database['prepare'];
    readonly batch?: D1Database['batch'];
    readonly exec?: D1Database['exec'];
    readonly withSession?: D1Database['withSession'];
  },
): D1Database {
  return new Proxy(base, {
    get(target, property) {
      if (property === 'prepare') {
        return overrides.prepare ?? target.prepare.bind(target);
      }

      if (property === 'batch') {
        return overrides.batch ?? target.batch.bind(target);
      }

      if (property === 'exec') {
        return overrides.exec ?? target.exec.bind(target);
      }

      if (property === 'withSession') {
        return overrides.withSession ?? target.withSession.bind(target);
      }

      return undefined;
    },
  });
}

/**
 * Builds a `D1Database` wrapper that forwards non-overridden methods to `base`.
 */
function wrapDatabase(
  base: D1Database,
  overrides: {
    readonly prepare: D1Database['prepare'];
    readonly batch?: D1Database['batch'];
  },
): D1Database {
  return overrideD1(base, overrides);
}

/**
 * Wraps `env.DB` so every `prepare(...).bind(...)` records its parameter count.
 *
 * Miniflare does not enforce D1's 100-parameter limit, so tests assert on these counts instead.
 * Bound statements are the real ones, so `batch` works.
 */
export function spyOnD1Binds(env: Env): D1SpyEnv {
  const bindCounts: Array<number> = [];
  const binds: Array<{ query: string; values: Array<unknown> }> = [];
  const real = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const db = wrapDatabase(env.DB, {
    prepare: (query) => {
      const statement = env.DB.prepare(query);
      const wrapped = wrapD1Statement(statement, {
        onBind: (bound, values) => {
          bindCounts.push(values.length);
          binds.push({ query, values });
          return bound;
        },
      });
      real.set(wrapped, statement);
      return wrapped;
    },
    batch: (statements) =>
      env.DB.batch(statements.map((statement) => real.get(statement) ?? statement)),
  });
  return { env: { ...env, DB: db }, bindCounts, binds };
}

/**
 * Environment whose D1 binding counts the statements it executes.
 */
export type D1CountEnv = {
  /**
   * Environment to run effects with.
   */
  env: Env;

  /**
   * Statements executed so far: one per `run`, `all`, `first` or `raw` call, and one per statement
   * of every `batch`. D1 counts batch statements toward its per-invocation query limit the same
   * way.
   */
  statements: () => number;
};

/**
 * Wraps `env.DB` so every executed statement is counted. Statements handed to `batch` are unwrapped
 * first, so the real binding runs them.
 */
export function countD1Statements(env: Env): D1CountEnv {
  let count = 0;
  const real = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  /**
   * Wraps one statement so executing it, or a statement bound from it, counts.
   */
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = wrapD1Statement(statement, {
      before: () => {
        count += 1;
      },
      onBind: (bound) => wrap(bound),
    });
    real.set(wrapped, statement);
    return wrapped;
  };
  const db = wrapDatabase(env.DB, {
    prepare: (query) => wrap(env.DB.prepare(query)),
    batch: (statements) => {
      count += statements.length;
      return env.DB.batch(statements.map((statement) => real.get(statement) ?? statement));
    },
  });
  return { env: { ...env, DB: db }, statements: () => count };
}

/**
 * Observes real statement replies (including committed writes), without replacing execution. A
 * matching statement inside a `batch` runs its hook after the whole batch committed, once per
 * matching statement.
 */
export function afterD1Statement(
  env: Env,
  matches: (query: string) => boolean,
  after: (query: string, result: unknown) => void | Promise<void>,
): Env {
  const real = new WeakMap<
    D1PreparedStatement,
    { statement: D1PreparedStatement; query: string }
  >();
  /**
   * Proxies a statement so a matching execution runs the after hook.
   */
  const wrap = (statement: D1PreparedStatement, query: string): D1PreparedStatement => {
    const wrapped = wrapD1Statement(statement, {
      onBind: (bound) => wrap(bound, query),
      after: async (result) => {
        if (matches(query)) {
          await after(query, result);
        }
      },
    });
    real.set(wrapped, { statement, query });
    return wrapped;
  };
  const db = wrapDatabase(env.DB, {
    prepare: (query) => {
      const statement = env.DB.prepare(query);
      return matches(query) ? wrap(statement, query) : statement;
    },
    batch: async <T = unknown>(
      statements: Array<D1PreparedStatement>,
    ): Promise<Array<D1Result<T>>> => {
      const results = await env.DB.batch<T>(
        statements.map((statement) => real.get(statement)?.statement ?? statement),
      );
      await statements.reduce(
        (chain, statement, index) =>
          chain.then(async () => {
            const query = real.get(statement)?.query;
            if (query !== undefined) {
              await after(query, results[index]);
            }

            return undefined;
          }),
        Promise.resolve(),
      );
      return results;
    },
  });
  return { ...env, DB: db };
}

/**
 * Runs `before` once, right before the `occurrence`-th (by default the first) execution of a
 * statement whose SQL matches, on its own or as part of a `batch`: another request that slips in
 * between a request's read of a row and its conditional write.
 */
export function beforeD1Statement(
  env: Env,
  matches: (query: string) => boolean,
  before: () => Promise<void>,
  occurrence = 1,
): Env {
  let seen = 0;
  const marked = new WeakSet<D1PreparedStatement>();
  const real = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  /**
   * Runs the before hook on the configured occurrence only.
   */
  const once = async () => {
    seen += 1;
    if (seen === occurrence) {
      await before();
    }
  };
  /**
   * Proxies a statement so a matching execution waits for the before hook.
   */
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = wrapD1Statement(statement, {
      onBind: (bound) => wrap(bound),
      before: once,
    });
    real.set(wrapped, statement);
    marked.add(wrapped);
    return wrapped;
  };
  const db = wrapDatabase(env.DB, {
    prepare: (query) => {
      const statement = env.DB.prepare(query);
      return matches(query) ? wrap(statement) : statement;
    },
    batch: async <T = unknown>(
      statements: Array<D1PreparedStatement>,
    ): Promise<Array<D1Result<T>>> => {
      if (statements.some((statement) => marked.has(statement))) {
        await once();
      }

      return env.DB.batch<T>(statements.map((statement) => real.get(statement) ?? statement));
    },
  });
  return { ...env, DB: db };
}
