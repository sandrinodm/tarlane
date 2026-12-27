import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Repository-to-blob reachability links.
 */
export const dockerRepositoryBlobs = table(
  'docker_repository_blobs',
  {
    /**
     * Repository that can serve the blob.
     */
    repositoryName: Schema.String,

    /**
     * Linked blob digest.
     */
    blobDigest: Schema.String,

    /**
     * Credential that first linked this blob to the repository.
     */
    linkedByCredentialId: Schema.NullOr(Schema.String),

    /**
     * Unix timestamp for when the repository gained the blob.
     */
    createdAt: Schema.Int,
  },
  ['createdAt'],
);
