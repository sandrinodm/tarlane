import { Context, Effect, Layer } from 'effect';

/**
 * One package read recorded for download statistics.
 */
export type DownloadEvent = {
  /**
   * Package name.
   */
  packageName: string;

  /**
   * Version or tarball filename that was served.
   */
  reference: string;

  /**
   * Whether the bytes came from this registry or an upstream passthrough.
   */
  source: 'local' | 'upstream';

  /**
   * Registry token that made the request, when authenticated.
   */
  tokenId: string | null;

  /**
   * Bytes served, when known.
   */
  bytes: number;
};

/**
 * Records package downloads in Workers Analytics Engine.
 *
 * Analytics Engine writes are fire-and-forget and do not touch D1, so every tarball download can be
 * counted without a database write per install. Data points use `index1 = package name`, blobs
 * `[package, reference, source, token id]`, and doubles `[count, bytes]`.
 */
export class DownloadEvents extends Context.Service<
  DownloadEvents,
  {
    /**
     * Records one download; never fails the request.
     */
    readonly record: (event: DownloadEvent) => Effect.Effect<void>;
  }
>()('@tarlane/npm-registry/DownloadEvents') {
  /**
   * Builds the service from the optional `DOWNLOADS` dataset binding; without one, downloads are
   * not recorded.
   */
  static layer(dataset: AnalyticsEngineDataset | undefined): Layer.Layer<DownloadEvents> {
    return Layer.succeed(
      DownloadEvents,
      DownloadEvents.of({
        record: (event) =>
          dataset === undefined
            ? Effect.void
            : Effect.try({
                try: () =>
                  dataset.writeDataPoint({
                    indexes: [event.packageName],
                    blobs: [event.packageName, event.reference, event.source, event.tokenId ?? ''],
                    doubles: [1, event.bytes],
                  }),
                catch: () => 'write_failed' as const,
              }).pipe(Effect.ignore),
      }),
    );
  }
}
