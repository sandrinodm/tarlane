import type { Load, Screen } from '@/ui/elements.ts';

import { getDockerOperationsSnapshotHandler } from '@/features/images/operations/operations.server.ts';
import { byteCell, bytes, date, facts, rows, section, state } from '@/ui/elements.ts';
import { Effect } from 'effect';

/**
 * Active upload progress and recent failures share the same storage snapshot.
 */
export const operations = Effect.fn('Dashboard.operations')(function* (): Load<Screen> {
  const { storage: s, uploads, failedPushes } = yield* getDockerOperationsSnapshotHandler();
  return {
    title: 'Operations',
    draw: (h) =>
      h.div.children(
        facts(h, {
          Blobs: bytes(s.blobBytes),
          Manifests: bytes(s.manifestBytes),
          Linked: bytes(s.linkedBlobBytes),
          Unreferenced: bytes(s.unreferencedBlobBytes),
          Deleted: String(s.softDeletedManifests),
          'Cleanup candidates': String(s.cleanupCandidates),
        }),
        section(
          h,
          'Uploads',
          rows(h, 'uploads', ['Repository', 'Status', 'Received', 'Updated', 'Expires', 'Error'], {
            body: uploads.map((u) => [
              u.repositoryName,
              state(h, u.status),
              byteCell(h, u.byteOffset),
              date(h, u.updatedAt),
              date(h, u.expiresAt),
              u.errorCode,
            ]),
          }),
        ),
        section(
          h,
          'Failed pushes',
          rows(h, 'failed pushes', ['Repository', 'Reference', 'Status', 'Started', 'Error'], {
            body: failedPushes.map((p) => [
              p.repositoryName,
              p.reference,
              state(h, p.status),
              date(h, p.startedAt),
              p.errorMessage ?? p.errorCode,
            ]),
          }),
        ),
      ),
  };
});
