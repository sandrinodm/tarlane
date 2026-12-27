/**
 * Worker routing props for a custom domain or the default `workers.dev` hostname.
 *
 * When a custom domain is configured, both the stable `workers.dev` route and per-version preview
 * URLs are disabled so zone-level controls cannot be bypassed. When no custom domain is configured,
 * the stable `workers.dev` route stays enabled for `Worker.URL` while per-version preview URLs
 * remain disabled.
 */
export function domainProps(domain: string | undefined):
  | {
      /**
       * Custom domain attached to the Worker.
       */
      readonly domain: string;

      /**
       * Disables both the stable `workers.dev` route and per-version preview URLs.
       */
      readonly workersDev: false;
    }
  | {
      /**
       * Keeps only the stable `workers.dev` route enabled, with per-version preview URLs disabled.
       */
      readonly workersDev: {
        /**
         * Keeps the stable `<worker>.<account>.workers.dev` route active.
         */
        readonly enabled: true;

        /**
         * Disables per-version preview URLs.
         */
        readonly previewsEnabled: false;
      };
    } {
  return domain === undefined
    ? { workersDev: { enabled: true, previewsEnabled: false } }
    : { domain, workersDev: false };
}
