/**
 * Public trusted publisher provider claims used to resolve immutable identity.
 */
export type TrustedPublisherIdentityInput =
  | {
      provider: 'github';
      claims: { repository: string };
    }
  | {
      provider: 'gitlab';
      claims: { project_path: string };
    };

/**
 * Immutable provider identity persisted internally for takeover resistance.
 */
export type TrustedPublisherIdentity = {
  /**
   * Immutable repository or project identifier from the provider API.
   */
  repositoryId: string;

  /**
   * Immutable repository owner or namespace identifier from the provider API.
   */
  repositoryOwnerId: string;
};

/**
 * User agent sent to provider APIs while resolving repository identity. Shared with
 * `@tarlane/trusted-publishing/effect`; not part of the public API.
 */
export const resolverUserAgent = 'tarlane-trusted-publisher-resolver';

/**
 * Stable failure message for identity resolution errors. Shared with
 * `@tarlane/trusted-publishing/effect`; not part of the public API.
 */
export const resolveFailureMessage = 'Unable to resolve trusted publisher repository identity';

/**
 * Whether the repository or project claim of an identity lookup is well formed. Shared with
 * `@tarlane/trusted-publishing/effect`; not part of the public API.
 */
export function isIdentityClaimSafe(input: TrustedPublisherIdentityInput): boolean {
  return input.provider === 'github'
    ? isGitHubRepositoryClaim(input.claims.repository)
    : isGitLabProjectPathClaim(input.claims.project_path);
}

/**
 * Failure message for a repository the provider API answered 401, 403 or 404 for, naming the
 * setting that grants access to private repositories. Shared with
 * `@tarlane/trusted-publishing/effect`; not part of the public API.
 */
export function privateRepositoryMessage(
  provider: TrustedPublisherIdentityInput['provider'],
): string {
  const variable =
    provider === 'github' ? 'TRUSTED_PUBLISHING_GITHUB_TOKEN' : 'TRUSTED_PUBLISHING_GITLAB_TOKEN';
  return (
    `Repository not found or private; ${variable} must be configured ` +
    'to use trusted publishing with private repositories'
  );
}

/**
 * GitHub `owner/name`: the owner is 1 to 39 letters, digits, hyphens or underscores (the last two
 * only inside the name, as in Enterprise Managed User handles), and the repository 1 to 100
 * letters, digits, `.`, `-` or `_`. `.` and `..` are no repository names, so the claim can never be
 * read as a dot segment of the API URL.
 */
export const GITHUB_REPOSITORY_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,37}[A-Za-z0-9])?\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

/**
 * GitLab project path: two or more `/`-separated segments of letters, digits, `.`, `-` and `_`,
 * none starting with `-` and none equal to `.` or `..`. GitLab lets group and project paths start
 * with `.` (`group/.dotfiles`), and the API URL carries the whole path as one encoded segment, so
 * only the two dot segments themselves are refused.
 */
export const GITLAB_PROJECT_PATH_PATTERN =
  /^(?!\.{1,2}(?:\/|$))[A-Za-z0-9_.][A-Za-z0-9_.-]*(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9_.][A-Za-z0-9_.-]*)+$/;

/**
 * Whether a GitHub repository claim is a well-formed `owner/name` that is safe to put into the
 * provider API URL.
 */
export function isGitHubRepositoryClaim(repository: string): boolean {
  return GITHUB_REPOSITORY_PATTERN.test(repository);
}

/**
 * Whether a GitLab project path claim is well formed and safe to put into the provider API URL.
 */
export function isGitLabProjectPathClaim(projectPath: string): boolean {
  return GITLAB_PROJECT_PATH_PATTERN.test(projectPath);
}

/**
 * Builds the GitHub repository API URL for a public repository claim. Shared with
 * `@tarlane/trusted-publishing/effect`; not part of the public API.
 */
export function githubRepositoryUrl(repository: string): string {
  const [owner, name] = repository.split('/');
  return `https://api.github.com/repos/${encodeURIComponent(owner ?? '')}/${encodeURIComponent(name ?? '')}`;
}

/**
 * Builds the GitLab project API URL for a public project path claim. Shared with
 * `@tarlane/trusted-publishing/effect`; not part of the public API.
 */
export function gitLabProjectUrl(projectPath: string): string {
  return `https://gitlab.com/api/v4/projects/${encodeURIComponent(projectPath)}`;
}
