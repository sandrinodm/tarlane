import * as Alchemy from 'alchemy';

import { createTarlaneStack } from './src/stack/stack.ts';

/**
 * Local development stack behind `pnpm dev`.
 *
 * Runs the dashboard and both registries from source with local D1, R2 and deployment state. The
 * stack refuses to deploy this entry to Cloudflare, and the published CLI doesn't include it.
 */
export default createTarlaneStack({ state: Alchemy.localState() });
