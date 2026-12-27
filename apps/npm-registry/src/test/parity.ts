import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';

import type { Env } from '../env.ts';

import flowsRecording from '../api/fixtures/flows.json';
import matrixRecording from '../api/fixtures/matrix.json';
import { fetchApi } from './fetch-api.ts';
import {
  bodyDifferences,
  decodeRecording,
  headerDifferences,
  sha256Hex,
  toBase64,
} from './parity-helpers.ts';

/**
 * One request to send to the edge.
 */
export type RequestSpec = {
  /**
   * HTTP method; defaults to GET.
   */
  method?: string;

  /**
   * Path and query as the client writes it, percent-escapes included.
   */
  path: string;

  /**
   * Request headers.
   */
  headers?: Record<string, string>;

  /**
   * Request body.
   */
  body?: BodyInit | null;

  /**
   * Label shown in a difference report; defaults to `METHOD path`.
   */
  label?: string;
};

/**
 * What a client sees of one response.
 */
export type Observed = {
  /**
   * Request label.
   */
  label: string;

  /**
   * HTTP status.
   */
  status: number;

  /**
   * All response headers, lowercase names, sorted.
   */
  headers: Array<[string, string]>;

  /**
   * Body as text, or as base64 when the content type is not textual.
   */
  body: string;

  /**
   * Whether the body was binary and is shown as base64.
   */
  binary: boolean;

  /**
   * How many times the edge handed work to the execution context.
   */
  waitUntilCalls: number;

  /**
   * SHA-256 of the body, set instead of `body` for bodies over `fullBodyLimit`.
   */
  bodyDigest?: string;

  /**
   * Size in bytes of a body that is only kept as a digest.
   */
  bodyBytes?: number;
};

/**
 * Content types whose bodies are compared as text: text, JSON and vendor JSON types, and any type
 * that names a charset.
 */
const TEXTUAL_CONTENT_TYPE_PATTERN =
  /^(text\/|application\/(json|vnd\.[\w.+-]+\+json))|\+json|charset=/i;

/**
 * Orders two header names by code unit, so sorted header lists are stable.
 */
function compareHeaderNames(left: string, right: string): number {
  if (left < right) {
    return -1;
  }

  if (left > right) {
    return 1;
  }

  return 0;
}

/**
 * Sends one request to the edge with a counting execution context, waits for its background work,
 * and records what the client sees.
 */
export async function observe(env: Env, spec: RequestSpec): Promise<Observed> {
  const request = new Request(`http://localhost${spec.path}`, {
    method: spec.method ?? 'GET',
    headers: spec.headers ?? {},
    body: spec.body ?? null,
  });
  const real = createExecutionContext();
  let waitUntilCalls = 0;
  const ctx: ExecutionContext = {
    props: real.props,
    exports: real.exports,
    tracing: real.tracing,
    abort: (...args) => real.abort(...args),
    mapVirtualHost: (...args) => real.mapVirtualHost(...args),
    passThroughOnException: () => {
      real.passThroughOnException();
    },
    waitUntil: (promise: Promise<unknown>) => {
      waitUntilCalls += 1;
      real.waitUntil(promise);
    },
  };
  const response = await fetchApi(env, request, ctx);
  const bytes = new Uint8Array(await response.arrayBuffer());
  await waitOnExecutionContext(real);
  const contentType = response.headers.get('content-type') ?? '';
  const binary = !TEXTUAL_CONTENT_TYPE_PATTERN.test(contentType) && bytes.length > 0;
  return {
    label: spec.label ?? `${spec.method ?? 'GET'} ${spec.path}`,
    status: response.status,
    headers: [...response.headers].toSorted(([a], [b]) => compareHeaderNames(a, b)),
    body: binary ? toBase64(bytes) : new TextDecoder().decode(bytes),
    binary,
    waitUntilCalls,
  };
}

/**
 * Values that follow the wall clock, so two requests never agree on them even against the same
 * state. Applied to every comparison.
 */
const clockPatterns: ReadonlyArray<readonly [RegExp, string]> = [
  [/"time":"\d+ms"/g, '"time":"<ms>"'],
  [/"time":"\d{4}-\d{2}-\d{2}T[\d:.]+Z"/g, '"time":"<now>"'],
  [/"_updated":\d+/g, '"_updated":<now>'],
];

/**
 * Values generated per run (ids, timestamps), which differ between two runs on separate names.
 * Applied only when the runs used different names.
 */
const generatedPatterns: ReadonlyArray<readonly [RegExp, string]> = [
  [/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, '<timestamp>'],
  [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>'],
  [/\b(?:wg|wl|tp|hook|stg|run|tok)_[A-Za-z0-9]{10,}/g, '<id>'],
  [/"(seq|last_seq)":\d+/g, '"$1":<n>'],
  [/\b(\d+)-[0-9a-f]{16}\b/g, '$1-<rev>'],
  [/\b(?:fnt|npm)_[A-Za-z0-9]{1,8}\.\.\.[A-Za-z0-9]+/g, '<token-mask>'],
];

/**
 * Replaces clock values and, when two runs used different names, the names and generated values, so
 * the observations of two runs can be compared.
 */
function normalize(
  observed: Observed,
  names: ReadonlyArray<string> = [],
  generated = names.length > 0,
): Observed {
  /**
   * Applies the replacements to one string.
   */
  const clean = (text: string): string => {
    let result = text;
    for (const name of names) {
      result = result.replaceAll(name, 'NS').replaceAll(encodeURIComponent(name), 'NS');
    }

    for (const [pattern, replacement] of generated
      ? [...generatedPatterns, ...clockPatterns]
      : clockPatterns) {
      result = result.replace(pattern, replacement);
    }

    return result;
  };
  return {
    ...observed,
    label: clean(observed.label),
    headers: observed.headers.map(([name, value]): [string, string] => [name, clean(value)]),
    body: observed.binary ? observed.body : clean(observed.body),
  };
}

/**
 * Replaces the values that differ from one run to the next (clock values, timestamps, generated
 * ids, revisions, sequence numbers, token masks), so a response can be compared with one recorded
 * in another run. Names are not replaced: the matrix uses fixed names.
 */
export function normalizeRun(observed: Observed): Observed {
  return normalize(observed, [], true);
}

/**
 * Bodies longer than this many characters are kept only as a digest.
 */
const fullBodyLimit = 65_536;

/**
 * Suffix of a run's namespace. It is the same on every run, because the package name is part of the
 * tarball and so of the recorded digests.
 */
const RUN_NAMESPACE_SUFFIX = 'a000000';

/**
 * Replaces a very large body by its digest and size. Idempotent, applied to the recording and to
 * what is replayed against it.
 */
export async function compact(observed: Observed): Promise<Observed> {
  if (observed.bodyDigest !== undefined || observed.body.length <= fullBodyLimit) {
    return observed;
  }

  return {
    ...observed,
    body: '',
    bodyDigest: await sha256Hex(observed.body),
    bodyBytes: observed.body.length,
  };
}

/**
 * What the recording stores for one response: everything but the request label.
 */
type RecordedResponse = Omit<Observed, 'label'>;

/**
 * Recorded answers of one fixture file. Responses are stored once however many requests got them;
 * each test lists its requests in the order they were sent.
 */
export type Recording = {
  /**
   * Distinct responses, headers and bodies verbatim.
   */
  templates: Array<RecordedResponse>;

  /**
   * Per test: the request label and the index of the response it got, in order.
   */
  tests: Record<string, Array<[label: string, template: number]>>;
};

/**
 * Replays the edge recording with reviewed contract changes applied to the affected responses. Each
 * step is still compared field by field.
 */
export function createRecorder(file: 'matrix' | 'flows') {
  const recorded: Recording = decodeRecording(file === 'matrix' ? matrixRecording : flowsRecording);
  const cursors = new Map<string, number>();
  return {
    /**
     * The recorded answer to the next request of a test.
     */
    next(test: string): Observed | undefined {
      const position = cursors.get(test) ?? 0;
      const entry = recorded.tests[test]?.[position];
      if (entry === undefined) {
        return undefined;
      }

      cursors.set(test, position + 1);
      const template = recorded.templates[entry[1]];
      return template === undefined ? undefined : { ...template, label: entry[0] };
    },

    /**
     * Tests of the recording that were not replayed to the end.
     */
    unfinished(): Array<string> {
      return Object.entries(recorded.tests)
        .filter(([test, entries]) => (cursors.get(test) ?? 0) !== entries.length)
        .map(
          ([test, entries]) => `${test}: replayed ${cursors.get(test) ?? 0} of ${entries.length}`,
        );
    },

    /**
     * How many requests the recording holds.
     */
    size(): number {
      return Object.values(recorded.tests).reduce((sum, entries) => sum + entries.length, 0);
    },
  };
}

/**
 * Headers that may differ from the recording, with the reason. Empty unless a difference was
 * investigated and accepted.
 */
const acceptedHeaderDifferences: ReadonlyMap<string, string> = new Map();

/**
 * Paths whose body is allowed to differ, with the reason. Each entry is a difference that was
 * investigated and accepted, not a silent skip.
 */
export const acceptedBodyDifferences: ReadonlyMap<string, string> = new Map([
  [
    '/-/openapi.json',
    'The recording holds the document the Hono edge generated from its routes; the HttpApi edge ' +
      'generates its own from the API definition. `openapi/export.spec.ts` pins the new document ' +
      'and the diff against the old one is in the phase 4 results.',
  ],
]);

/**
 * Lists how two observations differ, or nothing when a client cannot tell them apart.
 */
export function differences(
  expected: Observed,
  actual: Observed,
  ignoreBody = false,
): Array<string> {
  const found: Array<string> = [];
  if (expected.label !== actual.label) {
    found.push(
      `request: expected ${JSON.stringify(expected.label)}, actual ${JSON.stringify(actual.label)}`,
    );
  }

  if (expected.status !== actual.status) {
    found.push(`status: expected ${expected.status}, actual ${actual.status}`);
  }

  found.push(...headerDifferences(expected.headers, actual.headers, acceptedHeaderDifferences));

  if (!ignoreBody) {
    found.push(...bodyDifferences(expected, actual));
  }

  if (expected.waitUntilCalls !== actual.waitUntilCalls) {
    found.push(
      `waitUntil calls: expected ${expected.waitUntilCalls}, actual ${actual.waitUntilCalls}`,
    );
  }

  return found;
}

/**
 * Environments with registry-wide auth on and off. Each is built once so both runs share one env
 * runtime per mode.
 */
export function makeModes(base: Env) {
  return {
    required: { ...base, REGISTRY_REQUIRE_AUTH: 'true' } as Env,
    disabled: { ...base, REGISTRY_REQUIRE_AUTH: 'false' } as Env,
  };
}

/**
 * What a flow gets for one run.
 */
type FlowContext = {
  /**
   * Name stem of this flow; packages and tokens of the run start with it.
   */
  ns: string;

  /**
   * Environment of the run.
   */
  env: Env;

  /**
   * Secret of an administrator token owned by this run.
   */
  admin: string;

  /**
   * Secret of a member token owned by this run.
   */
  member: string;

  /**
   * Sends a request to the edge, keeps what came back for the comparison and returns it.
   */
  send: (spec: RequestSpec) => Promise<Observed>;

  /**
   * Records a value that is not an HTTP response, such as how often a stubbed upstream was called,
   * so it is compared with the recording as well.
   */
  note: (label: string, value: unknown) => void;
};

/**
 * One step-by-step scenario, replayed against the recording of the Hono edge.
 */
export type Flow = (context: FlowContext) => Promise<void>;

/**
 * The outcome of replaying a flow.
 */
export type FlowOutcome = {
  /**
   * Requests sent (and, when replaying, compared).
   */
  requests: number;

  /**
   * Readable differences; empty when the replay agrees with the recording.
   */
  differences: Array<string>;

  /**
   * How many responses had each status, to show the flow reached both its success and its failure
   * paths.
   */
  statuses: Record<number, number>;
};

/**
 * Generated token and package values that differ per run, replaced before the two runs are
 * compared.
 */
const flowSecretPattern = /\b(?:fnt|npm)_[A-Za-z0-9_-]{16,}/g;

/**
 * Normalizes one observation of a run: the run's namespace and generated values are replaced, and a
 * large body is kept only as a digest.
 */
async function scrubRunObservation(item: Observed, ns: string): Promise<Observed> {
  const result = normalize(item, [ns]);
  return compact({
    ...result,
    headers: result.headers.map(([key, value]): [string, string] => [
      key,
      value.replaceAll(flowSecretPattern, '<secret>'),
    ]),
    body: result.binary ? result.body : result.body.replaceAll(flowSecretPattern, '<secret>'),
  });
}

/**
 * Compares each observation of a run with the next recorded step of the same test, and counts the
 * statuses the run received.
 */
async function compareRunSteps(
  name: string,
  ns: string,
  observed: Array<Observed>,
  recorder: ReturnType<typeof createRecorder>,
): Promise<{ found: Array<string>; statuses: Record<number, number> }> {
  const found: Array<string> = [];
  const statuses: Record<number, number> = {};
  const scrubbed = await Promise.all(observed.map((item) => scrubRunObservation(item, ns)));
  for (const [index, actual] of scrubbed.entries()) {
    if (actual.status !== 0) {
      statuses[actual.status] = (statuses[actual.status] ?? 0) + 1;
    }

    const expected = recorder.next(name);
    if (expected === undefined) {
      found.push(
        `[${name}] step ${index + 1}: ${actual.label}\n    the recording has no such step`,
      );
      continue;
    }

    const diff = differences(expected, actual);
    if (diff.length > 0) {
      found.push(`[${name}] step ${index + 1}: ${actual.label}\n    ${diff.join('\n    ')}`);
    }
  }

  return { found, statuses };
}

/**
 * Runs a flow once and compares what a client saw with the recording, step by step, after replacing
 * the names and generated values.
 */
export async function runFlow(
  ...args: [
    name: string,
    env: Env,
    seed: (ns: string) => Promise<{ admin: string; member: string }>,
    flow: Flow,
    recorder: ReturnType<typeof createRecorder>,
  ]
): Promise<FlowOutcome> {
  const [name, env, seed, flow, recorder] = args;
  const ns = `${name}-${RUN_NAMESPACE_SUFFIX}`;
  const { admin, member } = await seed(ns);
  const observed: Array<Observed> = [];
  await flow({
    ns,
    env,
    admin,
    member,
    send: async (spec) => {
      const result = await observe(env, spec);
      observed.push(result);
      return result;
    },
    note: (label, value) => {
      observed.push({
        label: `note ${label}`,
        status: 0,
        headers: [],
        body: JSON.stringify(value),
        binary: false,
        waitUntilCalls: 0,
      });
    },
  });

  const { found, statuses } = await compareRunSteps(name, ns, observed, recorder);
  if (recorder.next(name) !== undefined) {
    found.push(`[${name}] the recording has more steps than the replay sent (${observed.length})`);
  }

  return { requests: observed.length, differences: found, statuses };
}
