import type { Schema } from 'effect';

import { describe, expect, it } from 'vite-plus/test';

import type { OidcProviderId } from './types.ts';

/**
 * Recursive JSON-or-undefined fixture value used to test validation error messages.
 */
type MessageCaseValue =
  | Schema.Json
  | undefined
  | ReadonlyArray<MessageCaseValue>
  | { readonly [key: string]: MessageCaseValue };

import { getProviderAdapter } from './index.ts';
import { firstProblem } from './schema.ts';
import { getWorkloadProviderAdapter } from './workloads.ts';

const ORG = '94b40e60-cfd5-486f-a04b-507abf27a83d';
const PROJECT = 'ff4d0d0d-5033-48c5-81e6-7c14a4715837';
const PIPELINE = 'c959a6e7-5b83-4bc1-b46f-37bf13513490';
const CONTEXT = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
const OWNER_ID = 'team_abc123';
const PROJECT_ID = 'prj_abc123';

/**
 * First validation problem of an input against a workload adapter's `{ type, claims }` schema, as
 * the web UI reads it (path without the `claims` segment, then the message).
 */
function problem(provider: string, input: unknown) {
  return getWorkloadProviderAdapter(provider)?.describeConfigProblem(input) ?? null;
}

/**
 * First validation problem of an input against a trusted publishing adapter's create schema.
 */
function createProblem(provider: OidcProviderId, input: unknown) {
  const schema = getProviderAdapter(provider)?.configCreateSchema;
  return schema === undefined ? null : firstProblem(schema, input);
}

/**
 * Copy of `claims` without one key (an absent key, unlike a key set to `undefined`).
 */
function without<T extends Record<string, unknown>>(claims: T, key: keyof T) {
  const { [key]: _removed, ...rest } = claims;
  return rest;
}

/**
 * Runs every case of a table and returns `{ name: problem }`.
 */
function table(provider: string, cases: Record<string, MessageCaseValue>) {
  return Object.fromEntries(
    Object.entries(cases).map(([name, input]) => [name, problem(provider, input)]),
  );
}

describe('workload validation messages', () => {
  it('github', () => {
    const claims = { repository: 'acme/widget' };
    expect(
      table('github', {
        missingRepository: { type: 'github', claims: {} },
        repositoryWrongType: { type: 'github', claims: { repository: 5 } },
        unknownClaim: { type: 'github', claims: { ...claims, branch: 'main' } },
        workflowRefEmpty: { type: 'github', claims: { ...claims, workflow_ref: '' } },
        workflowRefFileEmpty: {
          type: 'github',
          claims: { ...claims, workflow_ref: { file: '' } },
        },
        workflowRefWrongType: { type: 'github', claims: { ...claims, workflow_ref: 5 } },
        workflowRefUnknownKey: {
          type: 'github',
          claims: { ...claims, workflow_ref: { file: 'a.yml', extra: 1 } },
        },
        workflowRefFileWrongType: {
          type: 'github',
          claims: { ...claims, workflow_ref: { file: 5 } },
        },
        environmentWrongType: { type: 'github', claims: { ...claims, environment: 5 } },
        unknownTopLevelKey: { type: 'github', claims, extra: true },
        wrongType: { type: 'gitlab', claims },
        missingType: { claims },
        claimsMissing: { type: 'github' },
        claimsNotObject: { type: 'github', claims: 'acme/widget' },
        notAnObject: 'github',
        permissionsNotAllowedHere: { type: 'github', claims, permissions: ['createPackage'] },
      }),
    ).toMatchInlineSnapshot(`
      {
        "claimsMissing": {
          "message": "claims is required",
          "path": [
            "claims",
          ],
        },
        "claimsNotObject": {
          "message": "claims must be an object",
          "path": [
            "claims",
          ],
        },
        "environmentWrongType": {
          "message": "must be a string",
          "path": [
            "claims",
            "environment",
          ],
        },
        "missingRepository": {
          "message": "required",
          "path": [
            "claims",
            "repository",
          ],
        },
        "missingType": {
          "message": "required",
          "path": [
            "type",
          ],
        },
        "notAnObject": {
          "message": "configuration must be an object",
          "path": [],
        },
        "permissionsNotAllowedHere": {
          "message": "Unrecognized key",
          "path": [
            "permissions",
          ],
        },
        "repositoryWrongType": {
          "message": "must be a string",
          "path": [
            "claims",
            "repository",
          ],
        },
        "unknownClaim": {
          "message": "Unrecognized key",
          "path": [
            "claims",
            "branch",
          ],
        },
        "unknownTopLevelKey": {
          "message": "Unrecognized key",
          "path": [
            "extra",
          ],
        },
        "workflowRefEmpty": {
          "message": "must not be empty",
          "path": [
            "claims",
            "workflow_ref",
          ],
        },
        "workflowRefFileEmpty": {
          "message": "must not be empty",
          "path": [
            "claims",
            "workflow_ref",
            "file",
          ],
        },
        "workflowRefFileWrongType": {
          "message": "must be a string",
          "path": [
            "claims",
            "workflow_ref",
            "file",
          ],
        },
        "workflowRefUnknownKey": {
          "message": "Unrecognized key",
          "path": [
            "claims",
            "workflow_ref",
            "extra",
          ],
        },
        "workflowRefWrongType": {
          "message": "must be a workflow reference string or { file }",
          "path": [
            "claims",
            "workflow_ref",
          ],
        },
        "wrongType": {
          "message": "must be "github"",
          "path": [
            "type",
          ],
        },
      }
    `);
  });

  it('gitlab', () => {
    const claims = { project_path: 'group/project' };
    expect(
      table('gitlab', {
        missingProjectPath: { type: 'gitlab', claims: {} },
        projectPathWrongType: { type: 'gitlab', claims: { project_path: 5 } },
        unknownClaim: { type: 'gitlab', claims: { ...claims, branch: 'main' } },
        configRefEmpty: { type: 'gitlab', claims: { ...claims, ci_config_ref_uri: '' } },
        configRefFileEmpty: {
          type: 'gitlab',
          claims: { ...claims, ci_config_ref_uri: { file: '' } },
        },
        configRefWrongType: { type: 'gitlab', claims: { ...claims, ci_config_ref_uri: 5 } },
        configRefUnknownKey: {
          type: 'gitlab',
          claims: { ...claims, ci_config_ref_uri: { file: 'a.yml', extra: 1 } },
        },
        environmentWrongType: { type: 'gitlab', claims: { ...claims, environment: 5 } },
        unknownTopLevelKey: { type: 'gitlab', claims, extra: true },
        wrongType: { type: 'github', claims },
      }),
    ).toMatchInlineSnapshot(`
      {
        "configRefEmpty": {
          "message": "must not be empty",
          "path": [
            "claims",
            "ci_config_ref_uri",
          ],
        },
        "configRefFileEmpty": {
          "message": "must not be empty",
          "path": [
            "claims",
            "ci_config_ref_uri",
            "file",
          ],
        },
        "configRefUnknownKey": {
          "message": "Unrecognized key",
          "path": [
            "claims",
            "ci_config_ref_uri",
            "extra",
          ],
        },
        "configRefWrongType": {
          "message": "must be a CI config reference string or { file }",
          "path": [
            "claims",
            "ci_config_ref_uri",
          ],
        },
        "environmentWrongType": {
          "message": "must be a string",
          "path": [
            "claims",
            "environment",
          ],
        },
        "missingProjectPath": {
          "message": "required",
          "path": [
            "claims",
            "project_path",
          ],
        },
        "projectPathWrongType": {
          "message": "must be a string",
          "path": [
            "claims",
            "project_path",
          ],
        },
        "unknownClaim": {
          "message": "Unrecognized key",
          "path": [
            "claims",
            "branch",
          ],
        },
        "unknownTopLevelKey": {
          "message": "Unrecognized key",
          "path": [
            "extra",
          ],
        },
        "wrongType": {
          "message": "must be "gitlab"",
          "path": [
            "type",
          ],
        },
      }
    `);
  });

  it('circleci', () => {
    const claims = {
      'oidc.circleci.com/org-id': ORG,
      'oidc.circleci.com/project-id': PROJECT,
      'oidc.circleci.com/pipeline-definition-id': PIPELINE,
      'oidc.circleci.com/vcs-origin': 'github.com/acme/widget',
    };
    expect(
      table('circleci', {
        missingOrgId: {
          type: 'circleci',
          claims: { ...claims, 'oidc.circleci.com/org-id': undefined },
        },
        absentOrgId: { type: 'circleci', claims: without(claims, 'oidc.circleci.com/org-id') },
        absentVcsOrigin: {
          type: 'circleci',
          claims: without(claims, 'oidc.circleci.com/vcs-origin'),
        },
        orgIdNotUuid: {
          type: 'circleci',
          claims: { ...claims, 'oidc.circleci.com/org-id': 'nope' },
        },
        orgIdWrongType: { type: 'circleci', claims: { ...claims, 'oidc.circleci.com/org-id': 5 } },
        projectIdNotUuid: {
          type: 'circleci',
          claims: { ...claims, 'oidc.circleci.com/project-id': 'nope' },
        },
        projectIdEmpty: {
          type: 'circleci',
          claims: { ...claims, 'oidc.circleci.com/project-id': '' },
        },
        pipelineIdNotUuid: {
          type: 'circleci',
          claims: { ...claims, 'oidc.circleci.com/pipeline-definition-id': 'nope' },
        },
        emptyContextIds: {
          type: 'circleci',
          claims: { ...claims, 'oidc.circleci.com/context-ids': [] },
        },
        badContextId: {
          type: 'circleci',
          claims: { ...claims, 'oidc.circleci.com/context-ids': ['nope'] },
        },
        contextIdsWrongType: {
          type: 'circleci',
          claims: { ...claims, 'oidc.circleci.com/context-ids': CONTEXT },
        },
        vcsOriginBad: {
          type: 'circleci',
          claims: { ...claims, 'oidc.circleci.com/vcs-origin': 'github.com/acme' },
        },
        vcsOriginEmpty: {
          type: 'circleci',
          claims: { ...claims, 'oidc.circleci.com/vcs-origin': '' },
        },
        vcsOriginWrongType: {
          type: 'circleci',
          claims: { ...claims, 'oidc.circleci.com/vcs-origin': 5 },
        },
        unknownClaim: { type: 'circleci', claims: { ...claims, extra: 'x' } },
        unknownTopLevelKey: { type: 'circleci', claims, extra: true },
      }),
    ).toMatchInlineSnapshot(`
      {
        "absentOrgId": {
          "message": "required",
          "path": [
            "claims",
            "oidc.circleci.com/org-id",
          ],
        },
        "absentVcsOrigin": {
          "message": "required",
          "path": [
            "claims",
            "oidc.circleci.com/vcs-origin",
          ],
        },
        "badContextId": {
          "message": "must be a UUID",
          "path": [
            "claims",
            "oidc.circleci.com/context-ids",
            "0",
          ],
        },
        "contextIdsWrongType": {
          "message": "must be a list of UUIDs",
          "path": [
            "claims",
            "oidc.circleci.com/context-ids",
          ],
        },
        "emptyContextIds": {
          "message": "must list at least one context id",
          "path": [
            "claims",
            "oidc.circleci.com/context-ids",
          ],
        },
        "missingOrgId": {
          "message": "must be a UUID",
          "path": [
            "claims",
            "oidc.circleci.com/org-id",
          ],
        },
        "orgIdNotUuid": {
          "message": "must be a UUID",
          "path": [
            "claims",
            "oidc.circleci.com/org-id",
          ],
        },
        "orgIdWrongType": {
          "message": "must be a UUID",
          "path": [
            "claims",
            "oidc.circleci.com/org-id",
          ],
        },
        "pipelineIdNotUuid": {
          "message": "must be a UUID",
          "path": [
            "claims",
            "oidc.circleci.com/pipeline-definition-id",
          ],
        },
        "projectIdEmpty": {
          "message": "must be a UUID",
          "path": [
            "claims",
            "oidc.circleci.com/project-id",
          ],
        },
        "projectIdNotUuid": {
          "message": "must be a UUID",
          "path": [
            "claims",
            "oidc.circleci.com/project-id",
          ],
        },
        "unknownClaim": {
          "message": "Unrecognized key",
          "path": [
            "claims",
            "extra",
          ],
        },
        "unknownTopLevelKey": {
          "message": "Unrecognized key",
          "path": [
            "extra",
          ],
        },
        "vcsOriginBad": {
          "message": "must look like <vcs host>/<org>/<repo>",
          "path": [
            "claims",
            "oidc.circleci.com/vcs-origin",
          ],
        },
        "vcsOriginEmpty": {
          "message": "must look like <vcs host>/<org>/<repo>",
          "path": [
            "claims",
            "oidc.circleci.com/vcs-origin",
          ],
        },
        "vcsOriginWrongType": {
          "message": "must be a string",
          "path": [
            "claims",
            "oidc.circleci.com/vcs-origin",
          ],
        },
      }
    `);
  });

  it('vercel', () => {
    const claims = { owner_id: OWNER_ID, project_id: PROJECT_ID, environments: ['production'] };
    expect(
      table('vercel', {
        missingOwnerId: { type: 'vercel', claims: { ...claims, owner_id: undefined } },
        absentOwnerId: { type: 'vercel', claims: without(claims, 'owner_id') },
        absentProjectId: { type: 'vercel', claims: without(claims, 'project_id') },
        ownerIdBad: { type: 'vercel', claims: { ...claims, owner_id: 'acme corp' } },
        ownerIdEmpty: { type: 'vercel', claims: { ...claims, owner_id: '' } },
        projectIdBad: { type: 'vercel', claims: { ...claims, project_id: 'def456' } },
        projectIdWrongType: { type: 'vercel', claims: { ...claims, project_id: 5 } },
        environmentsMissing: {
          type: 'vercel',
          claims: { owner_id: OWNER_ID, project_id: PROJECT_ID },
        },
        environmentUnknown: { type: 'vercel', claims: { ...claims, environments: ['staging'] } },
        environmentsWrongType: {
          type: 'vercel',
          claims: { ...claims, environments: 'production' },
        },
        noEnvironments: { type: 'vercel', claims: { ...claims, environments: [] } },
        noEnvironmentsEmptyCustom: {
          type: 'vercel',
          claims: { ...claims, environments: [], custom_environment_ids: [] },
        },
        customIdBad: { type: 'vercel', claims: { ...claims, custom_environment_ids: ['staging'] } },
        tooManyCustomIds: {
          type: 'vercel',
          claims: {
            ...claims,
            custom_environment_ids: Array.from({ length: 21 }, (_, index) => `env_${index}`),
          },
        },
        unknownClaim: { type: 'vercel', claims: { ...claims, extra: true } },
        unknownTopLevelKey: { type: 'vercel', claims, extra: true },
      }),
    ).toMatchInlineSnapshot(`
      {
        "absentOwnerId": {
          "message": "required",
          "path": [
            "claims",
            "owner_id",
          ],
        },
        "absentProjectId": {
          "message": "required",
          "path": [
            "claims",
            "project_id",
          ],
        },
        "customIdBad": {
          "message": "custom environment IDs must look like env_…",
          "path": [
            "claims",
            "custom_environment_ids",
            "0",
          ],
        },
        "environmentUnknown": {
          "message": "must be development, preview, or production",
          "path": [
            "claims",
            "environments",
            "0",
          ],
        },
        "environmentsMissing": {
          "message": "required",
          "path": [
            "claims",
            "environments",
          ],
        },
        "environmentsWrongType": {
          "message": "must be a list",
          "path": [
            "claims",
            "environments",
          ],
        },
        "missingOwnerId": {
          "message": "must be a string",
          "path": [
            "claims",
            "owner_id",
          ],
        },
        "noEnvironments": {
          "message": "Select at least one environment or custom environment.",
          "path": [
            "claims",
          ],
        },
        "noEnvironmentsEmptyCustom": {
          "message": "Select at least one environment or custom environment.",
          "path": [
            "claims",
          ],
        },
        "ownerIdBad": {
          "message": "must be a Vercel team ID such as team_…",
          "path": [
            "claims",
            "owner_id",
          ],
        },
        "ownerIdEmpty": {
          "message": "must be a Vercel team ID such as team_…",
          "path": [
            "claims",
            "owner_id",
          ],
        },
        "projectIdBad": {
          "message": "must be a Vercel project ID such as prj_…",
          "path": [
            "claims",
            "project_id",
          ],
        },
        "projectIdWrongType": {
          "message": "must be a string",
          "path": [
            "claims",
            "project_id",
          ],
        },
        "tooManyCustomIds": {
          "message": "must have at most 20 entries",
          "path": [
            "claims",
            "custom_environment_ids",
          ],
        },
        "unknownClaim": {
          "message": "Unrecognized key",
          "path": [
            "claims",
            "extra",
          ],
        },
        "unknownTopLevelKey": {
          "message": "Unrecognized key",
          "path": [
            "extra",
          ],
        },
      }
    `);
  });
});

describe('trusted publisher create validation messages', () => {
  it('reports permissions problems for every provider', () => {
    const inputs = {
      github: { type: 'github', claims: { repository: 'acme/widget' } },
      gitlab: { type: 'gitlab', claims: { project_path: 'group/project' } },
      circleci: {
        type: 'circleci',
        claims: {
          'oidc.circleci.com/org-id': ORG,
          'oidc.circleci.com/project-id': PROJECT,
          'oidc.circleci.com/pipeline-definition-id': PIPELINE,
          'oidc.circleci.com/vcs-origin': 'github.com/acme/widget',
        },
      },
    } as const;

    expect(
      Object.fromEntries(
        (['github', 'gitlab', 'circleci'] as const).flatMap((provider) => [
          [`${provider}.empty`, createProblem(provider, { ...inputs[provider], permissions: [] })],
          [
            `${provider}.unknown`,
            createProblem(provider, { ...inputs[provider], permissions: ['publishEverything'] }),
          ],
          [
            `${provider}.notArray`,
            createProblem(provider, { ...inputs[provider], permissions: 'createPackage' }),
          ],
        ]),
      ),
    ).toMatchInlineSnapshot(`
      {
        "circleci.empty": {
          "message": "must list at least one permission",
          "path": [
            "permissions",
          ],
        },
        "circleci.notArray": {
          "message": "must be a list of permissions",
          "path": [
            "permissions",
          ],
        },
        "circleci.unknown": {
          "message": "must be createPackage, createStagedPackage, or manageDistTags",
          "path": [
            "permissions",
            "0",
          ],
        },
        "github.empty": {
          "message": "must list at least one permission",
          "path": [
            "permissions",
          ],
        },
        "github.notArray": {
          "message": "must be a list of permissions",
          "path": [
            "permissions",
          ],
        },
        "github.unknown": {
          "message": "must be createPackage, createStagedPackage, or manageDistTags",
          "path": [
            "permissions",
            "0",
          ],
        },
        "gitlab.empty": {
          "message": "must list at least one permission",
          "path": [
            "permissions",
          ],
        },
        "gitlab.notArray": {
          "message": "must be a list of permissions",
          "path": [
            "permissions",
          ],
        },
        "gitlab.unknown": {
          "message": "must be createPackage, createStagedPackage, or manageDistTags",
          "path": [
            "permissions",
            "0",
          ],
        },
      }
    `);
  });
});
