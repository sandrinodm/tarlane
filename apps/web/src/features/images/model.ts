import type { DockerViewerRole } from '@/server/services/docker-repository-grants.service.ts';

/**
 * Docker Image Summary shape.
 */
type DockerImageSummary = {
  /**
   * Name value.
   */
  name: string;

  /**
   * Namespace value.
   */
  namespace: string | null;

  /**
   * Visibility value.
   */
  visibility: string;

  /**
   * Description value.
   */
  description: string | null;

  /**
   * Tag Count value.
   */
  tagCount: number;

  /**
   * Manifest Count value.
   */
  manifestCount: number;

  /**
   * Blob Count value.
   */
  blobCount: number;

  /**
   * Storage Bytes value.
   */
  storageBytes: number;

  /**
   * Last Pushed At value.
   */
  lastPushedAt: number | null;

  /**
   * Last Pulled At value.
   */
  lastPulledAt: number | null;

  /**
   * Updated At value.
   */
  updatedAt: number;
};

/**
 * Docker Image Detail shape.
 */
export type DockerImageDetail = DockerImageSummary & {
  /**
   * Whether the registry allows deleting tags and manifests.
   */
  deleteEnabled: boolean;

  /**
   * The signed-in user's effective role on this repository: administrator, grant role, or none.
   */
  viewerRole: DockerViewerRole;

  tags: Array<{ tag: string; digest: string; updatedAt: number }>;

  /**
   * Whether older tags exist beyond this page.
   */
  tagsHasMore: boolean;

  manifests: Array<{
    digest: string;
    mediaType: string;
    size: number;
    createdAt: number;
    deletedAt: number | null;
  }>;

  /**
   * Whether older manifests exist beyond this page.
   */
  manifestsHasMore: boolean;
  pushAttempts: Array<{
    id: string;
    reference: string | null;
    status: string;
    startedAt: number;
    finishedAt: number | null;
  }>;
};
