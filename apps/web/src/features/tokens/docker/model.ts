/**
 * Docker Credential Create Result shape.
 */
export type DockerCredentialCreateResult = {
  /**
   * Id value.
   */
  id: string;

  /**
   * Secret value.
   */
  secret: string;

  /**
   * Mask value.
   */
  mask: string;
};

/**
 * Docker Credential Summary shape.
 */
export type DockerCredentialSummary = {
  /**
   * Id value.
   */
  id: string;

  /**
   * Dashboard user who owns the token.
   */
  ownerUserId: string | null;

  /**
   * Created At value.
   */
  createdAt: number;

  /**
   * Expires At value.
   */
  expiresAt: number | null;

  /**
   * Last Used At value.
   */
  lastUsedAt: number | null;

  /**
   * Name value.
   */
  name: string;

  /**
   * Mask value.
   */
  mask: string;

  /**
   * Kind value.
   */
  kind: string;

  /**
   * Revoked At value.
   */
  revokedAt: number | null;

  /**
   * Grants value.
   */
  grants: Array<string>;
};

/**
 * One page of Docker credentials, newest first.
 */
export type DockerCredentialPage = {
  /**
   * Credentials of this page, newest first with ties broken by id.
   */
  credentials: Array<DockerCredentialSummary>;

  /**
   * Whether older credentials exist beyond this page.
   */
  hasMore: boolean;
};
