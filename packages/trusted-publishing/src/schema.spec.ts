import { Option, Schema } from 'effect';
import { describe, expect, it } from 'vite-plus/test';

import { CircleCIConfigCreateSchema, CircleCIConfigSchema } from './circleci.ts';
import { GitHubConfigCreateSchema, GitHubConfigSchema, GitHubWorkflowRefSchema } from './github.ts';
import { GitLabConfigCreateSchema, GitLabConfigRefSchema, GitLabConfigSchema } from './gitlab.ts';
import { TrustedPublisherPermissionsSchema } from './permissions.ts';
import {
  decodeStrictOption,
  decodeStrictResult,
  firstProblem,
  isStrictlyValid,
  strictParse,
  TrustedPublisherConfigIdSchema,
} from './schema.ts';
import { VercelWorkloadClaimsSchema, VercelWorkloadConfigSchema } from './vercel.ts';
import { getWorkloadProviderAdapter } from './workloads.ts';

const ID = 'tp_0123456789ABCDefghiJK';
const CIRCLE_CLAIMS = {
  'oidc.circleci.com/org-id': '94b40e60-cfd5-486f-a04b-507abf27a83d',
  'oidc.circleci.com/project-id': 'ff4d0d0d-5033-48c5-81e6-7c14a4715837',
  'oidc.circleci.com/pipeline-definition-id': 'c959a6e7-5b83-4bc1-b46f-37bf13513490',
  'oidc.circleci.com/vcs-origin': 'github.com/acme/widget',
};
const VERCEL_CLAIMS = { owner_id: 'team_abc', project_id: 'prj_abc', environments: ['production'] };

/**
 * Every exported schema with a valid sample, the path of its `claims` object (when it has one), and
 * whether the sample must also carry an `id`.
 */
const configSchemas = [
  [
    'GitHubConfigCreateSchema',
    GitHubConfigCreateSchema,
    { type: 'github', claims: { repository: 'acme/widget' } },
  ],
  [
    'GitHubConfigSchema',
    GitHubConfigSchema,
    { id: ID, type: 'github', claims: { repository: 'acme/widget' } },
  ],
  [
    'GitLabConfigCreateSchema',
    GitLabConfigCreateSchema,
    { type: 'gitlab', claims: { project_path: 'group/project' } },
  ],
  [
    'GitLabConfigSchema',
    GitLabConfigSchema,
    { id: ID, type: 'gitlab', claims: { project_path: 'group/project' } },
  ],
  [
    'CircleCIConfigCreateSchema',
    CircleCIConfigCreateSchema,
    { type: 'circleci', claims: CIRCLE_CLAIMS },
  ],
  [
    'CircleCIConfigSchema',
    CircleCIConfigSchema,
    { id: ID, type: 'circleci', claims: CIRCLE_CLAIMS },
  ],
  [
    'VercelWorkloadConfigSchema',
    VercelWorkloadConfigSchema,
    { type: 'vercel', claims: VERCEL_CLAIMS },
  ],
] as const;

describe('strict decoding', () => {
  it('reports the strict parse options', () => {
    expect(strictParse).toEqual({ onExcessProperty: 'error' });
  });

  it.each(configSchemas)(
    '%s accepts its sample and rejects unknown keys at the top level and in claims',
    (_name, schema, sample) => {
      expect(isStrictlyValid(schema, sample)).toBe(true);
      expect(isStrictlyValid(schema, { ...sample, extra: true })).toBe(false);
      expect(
        isStrictlyValid(schema, { ...sample, claims: { ...sample.claims, extra: true } }),
      ).toBe(false);
    },
  );

  it.each(configSchemas)(
    '%s strips unknown keys when decoded without the strict options',
    (_name, schema, sample) => {
      // Documents why every decode in the package must go through the strict helpers.
      expect(Option.isSome(Schema.decodeUnknownOption(schema)({ ...sample, extra: true }))).toBe(
        true,
      );
    },
  );

  it('rejects unknown keys in workflow selectors and in Vercel claims', () => {
    expect(isStrictlyValid(GitHubWorkflowRefSchema, { file: 'a.yml', extra: 1 })).toBe(false);
    expect(isStrictlyValid(GitLabConfigRefSchema, { file: 'a.yml', extra: 1 })).toBe(false);
    expect(isStrictlyValid(VercelWorkloadClaimsSchema, { ...VERCEL_CLAIMS, extra: 1 })).toBe(false);
  });

  it('rejects unknown keys through the workload adapters too', () => {
    for (const [provider, claims] of [
      ['github', { repository: 'acme/widget' }],
      ['gitlab', { project_path: 'group/project' }],
      ['circleci', CIRCLE_CLAIMS],
      ['vercel', VERCEL_CLAIMS],
    ] as const) {
      const adapter = getWorkloadProviderAdapter(provider)!;
      expect(adapter.describeConfigProblem({ type: provider, claims })).toBeNull();
      expect(
        adapter.describeConfigProblem({ type: provider, claims: { ...claims, extra: 1 } }),
      ).toEqual({
        path: ['claims', 'extra'],
        message: 'Unrecognized key',
      });
      expect(adapter.describeConfigProblem({ type: provider, claims, extra: 1 })).toEqual({
        path: ['extra'],
        message: 'Unrecognized key',
      });
    }
  });

  it('exposes Option and Result decoders over the strict options', () => {
    expect(
      Option.isSome(decodeStrictOption(TrustedPublisherPermissionsSchema)(['createPackage'])),
    ).toBe(true);
    expect(Option.isNone(decodeStrictOption(TrustedPublisherPermissionsSchema)([]))).toBe(true);
    expect(decodeStrictResult(TrustedPublisherPermissionsSchema)(['nope'])._tag).toBe('Failure');
  });

  it('describes the first problem as path segments and a message', () => {
    expect(firstProblem(TrustedPublisherPermissionsSchema, ['createPackage', 'nope'])).toEqual({
      path: ['1'],
      message: 'must be createPackage, createStagedPackage, or manageDistTags',
    });
    expect(firstProblem(TrustedPublisherPermissionsSchema, ['createPackage'])).toBeNull();
  });
});

describe('trusted publisher config ids', () => {
  // Same verdicts as zod 4's `z.string().uuid()`, so the accepted ids do not change.
  it.each([
    ['tp_0123456789ABCDefghiJK', true],
    ['wg_0123456789ABCDefghiJK', true],
    ['tp_0123456789ABCDefghiJ', false],
    ['xx_0123456789ABCDefghiJK', false],
    ['3b241101-e2bb-4255-8caf-4136c566a962', true],
    ['3B241101-E2BB-4255-8CAF-4136C566A962', true],
    ['00000000-0000-0000-0000-000000000000', true],
    ['ffffffff-ffff-ffff-ffff-ffffffffffff', true],
    ['FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF', false],
    ['3b241101-e2bb-9255-8caf-4136c566a962', false],
    ['3b241101-e2bb-0255-8caf-4136c566a962', false],
    ['3b241101-e2bb-4255-7caf-4136c566a962', false],
    ['3b241101e2bb42558caf4136c566a962', false],
    ['3b241101-e2bb-8255-bcaf-4136c566a962', true],
    ['', false],
    [' 3b241101-e2bb-4255-8caf-4136c566a962', false],
    ['3b241101-e2bb-4255-8caf-4136c566a962\n', false],
  ] as const)('%j -> %s', (id, valid) => {
    expect(isStrictlyValid(TrustedPublisherConfigIdSchema, id)).toBe(valid);
  });

  it('rejects non-strings', () => {
    expect(isStrictlyValid(TrustedPublisherConfigIdSchema, 5)).toBe(false);
    expect(isStrictlyValid(TrustedPublisherConfigIdSchema, null)).toBe(false);
  });
});

describe('CircleCI uuid claims', () => {
  it('accepts either case and lowercases the output', () => {
    const upper = {
      ...CIRCLE_CLAIMS,
      'oidc.circleci.com/org-id': CIRCLE_CLAIMS['oidc.circleci.com/org-id'].toUpperCase(),
    };
    const decoded = decodeStrictOption(CircleCIConfigCreateSchema)({
      type: 'circleci',
      claims: upper,
    });
    expect(Option.getOrNull(decoded)?.claims['oidc.circleci.com/org-id']).toBe(
      CIRCLE_CLAIMS['oidc.circleci.com/org-id'],
    );
  });
});

describe('Vercel canonical claims', () => {
  it('sorts and deduplicates, and omits an empty custom environment list', () => {
    const decoded = decodeStrictOption(VercelWorkloadClaimsSchema)({
      ...VERCEL_CLAIMS,
      environments: ['production', 'development', 'production'],
      custom_environment_ids: [],
    });
    expect(Option.getOrNull(decoded)).toEqual({
      ...VERCEL_CLAIMS,
      environments: ['development', 'production'],
    });
    expect(JSON.stringify(Option.getOrNull(decoded))).toBe(
      '{"owner_id":"team_abc","project_id":"prj_abc","environments":["development","production"]}',
    );
  });
});
