/**
 * Docker Operations Snapshot shape.
 */
export type DockerOperationsSnapshot = {
  /**
   * Storage value.
   */
  storage: {
    blobBytes: number;
    manifestBytes: number;
    linkedBlobBytes: number;
    unreferencedBlobBytes: number;
    softDeletedManifests: number;
    cleanupCandidates: number;
  };

  /**
   * Uploads value.
   */
  uploads: Array<DockerUploadOperation>;

  /**
   * Failed Pushes value.
   */
  failedPushes: Array<DockerFailedPushOperation>;
};

/**
 * Docker Upload Operation shape.
 */
type DockerUploadOperation = {
  /**
   * Id value.
   */
  id: string;

  /**
   * Repository Name value.
   */
  repositoryName: string;

  /**
   * Status value.
   */
  status: string;

  /**
   * Byte Offset value.
   */
  byteOffset: number;

  /**
   * Expires At value.
   */
  expiresAt: number;

  /**
   * Updated At value.
   */
  updatedAt: number;

  /**
   * Expected Digest value.
   */
  expectedDigest: string | null;

  /**
   * Error Code value.
   */
  errorCode: string | null;
};

/**
 * Docker Failed Push Operation shape.
 */
type DockerFailedPushOperation = {
  /**
   * Id value.
   */
  id: string;

  /**
   * Repository Name value.
   */
  repositoryName: string;

  /**
   * Reference value.
   */
  reference: string | null;

  /**
   * Status value.
   */
  status: string;

  /**
   * Error Code value.
   */
  errorCode: string | null;

  /**
   * Error Message value.
   */
  errorMessage: string | null;

  /**
   * Started At value.
   */
  startedAt: number;

  /**
   * Finished At value.
   */
  finishedAt: number | null;
};
