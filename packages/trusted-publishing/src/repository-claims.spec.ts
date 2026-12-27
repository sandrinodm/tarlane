import { describe, expect, it } from 'vite-plus/test';

import { GitHubConfigCreateSchema, githubProvider } from './github.ts';
import { GitLabConfigCreateSchema, gitlabProvider } from './gitlab.ts';
import {
  githubRepositoryUrl,
  gitLabProjectUrl,
  isGitHubRepositoryClaim,
  isGitLabProjectPathClaim,
} from './identity.ts';
import { firstProblem, isStrictlyValid } from './schema.ts';

const validGitHubRepositories = [
  'a/b',
  'tarlane-dev/registry',
  'Org_1/repo.js',
  'acme/.github',
  'acme/a..b',
  'acme/_underscore',
  'user_shortcode/repo',
  `${'a'.repeat(39)}/name`,
  `acme/${'n'.repeat(100)}`,
];

const invalidGitHubRepositories = [
  '../user',
  './user',
  'acme/..',
  'acme/.',
  '../..',
  '.../x',
  'acme',
  'acme/',
  '/registry',
  'acme/registry/extra',
  'acme/reg istry',
  'acme/reg?istry',
  'acme/reg#istry',
  'acme/reg%2e',
  'acme/%2e%2e',
  'acme/naïve',
  'acme/\u0000',
  '-acme/registry',
  'acme-/registry',
  'ac me/registry',
  'acme.dev/registry',
  `${'a'.repeat(40)}/name`,
  `acme/${'n'.repeat(101)}`,
  'acme/registry\n',
];

describe('GitHub repository claims', () => {
  it.each(validGitHubRepositories)('accepts %s', (repository) => {
    expect(isGitHubRepositoryClaim(repository)).toBe(true);
    expect(
      isStrictlyValid(GitHubConfigCreateSchema, { type: 'github', claims: { repository } }),
    ).toBe(true);
    expect(
      githubProvider.normalizeConfig({ type: 'github', claims: { repository } }),
    ).not.toBeNull();
  });

  it.each(invalidGitHubRepositories)('rejects %j', (repository) => {
    expect(isGitHubRepositoryClaim(repository)).toBe(false);
    expect(
      isStrictlyValid(GitHubConfigCreateSchema, { type: 'github', claims: { repository } }),
    ).toBe(false);
    expect(githubProvider.normalizeConfig({ type: 'github', claims: { repository } })).toBeNull();
  });

  it('reports a malformed repository with a message that names the expected form', () => {
    expect(
      firstProblem(GitHubConfigCreateSchema, { type: 'github', claims: { repository: '../user' } }),
    ).toEqual({
      path: ['claims', 'repository'],
      message: 'must look like owner/name',
    });
    expect(
      firstProblem(GitHubConfigCreateSchema, { type: 'github', claims: { repository: 42 } }),
    ).toEqual({
      path: ['claims', 'repository'],
      message: 'must be a string',
    });
    expect(firstProblem(GitHubConfigCreateSchema, { type: 'github', claims: {} })).toEqual({
      path: ['claims', 'repository'],
      message: 'required',
    });
  });

  it('keeps every accepted repository inside the repos path of the API URL', () => {
    for (const repository of validGitHubRepositories) {
      const url = new URL(githubRepositoryUrl(repository));
      expect(url.origin).toBe('https://api.github.com');
      expect(url.pathname.startsWith('/repos/')).toBe(true);
    }
  });
});

const validGitLabProjects = [
  'group/project',
  'group/sub.group/project-1',
  '_group/_project',
  'g/p.name',
  'a/b/c/d/e',
];

const invalidGitLabProjects = [
  '..',
  '../x',
  'group/..',
  'group/.',
  './project',
  'group',
  'group/',
  '/project',
  'group//project',
  '-group/project',
  'group/-project',
  'group/pro ject',
  'group/pro?ject',
  'group/pro#ject',
  'group/%2e%2e',
  'group/projéct',
  'group/project\n',
];

describe('GitLab project path claims', () => {
  it.each(validGitLabProjects)('accepts %s', (project_path) => {
    expect(isGitLabProjectPathClaim(project_path)).toBe(true);
    expect(
      isStrictlyValid(GitLabConfigCreateSchema, { type: 'gitlab', claims: { project_path } }),
    ).toBe(true);
    expect(
      gitlabProvider.normalizeConfig({ type: 'gitlab', claims: { project_path } }),
    ).not.toBeNull();
  });

  it.each(invalidGitLabProjects)('rejects %j', (project_path) => {
    expect(isGitLabProjectPathClaim(project_path)).toBe(false);
    expect(
      isStrictlyValid(GitLabConfigCreateSchema, { type: 'gitlab', claims: { project_path } }),
    ).toBe(false);
    expect(gitlabProvider.normalizeConfig({ type: 'gitlab', claims: { project_path } })).toBeNull();
  });

  it('reports a malformed project path with a message that names the expected form', () => {
    expect(
      firstProblem(GitLabConfigCreateSchema, { type: 'gitlab', claims: { project_path: 'group' } }),
    ).toEqual({
      path: ['claims', 'project_path'],
      message: 'must look like group/project',
    });
  });

  // GitLab paths may start with `.`; only the dot segments themselves are refused.
  it.each(['group/.dotfiles', '.group/project', 'group/.sub/project', 'group/...', 'group/..x'])(
    'accepts the dot-prefixed path %s',
    (project_path) => {
      expect(isGitLabProjectPathClaim(project_path)).toBe(true);
      expect(
        gitlabProvider.normalizeConfig({ type: 'gitlab', claims: { project_path } }),
      ).not.toBeNull();
      const url = new URL(gitLabProjectUrl(project_path));
      expect(url.pathname.split('/')).toHaveLength(5);
    },
  );

  it.each(['group/./project', 'group/../project', './..', '../group/project'])(
    'rejects the dot segment in %j',
    (project_path) => {
      expect(isGitLabProjectPathClaim(project_path)).toBe(false);
      expect(
        gitlabProvider.normalizeConfig({ type: 'gitlab', claims: { project_path } }),
      ).toBeNull();
    },
  );

  it('sends the whole project path as one encoded API path segment', () => {
    for (const projectPath of validGitLabProjects) {
      const url = new URL(gitLabProjectUrl(projectPath));
      expect(url.origin).toBe('https://gitlab.com');
      expect(url.pathname.split('/')).toHaveLength(5);
      expect(url.pathname.startsWith('/api/v4/projects/')).toBe(true);
    }
  });
});
