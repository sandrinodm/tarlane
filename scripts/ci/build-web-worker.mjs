import { compatibility } from '@tarlane/workers/defaults';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { repo } from './repo-files.mjs';

/**
 * Absolute path to the dashboard workspace root.
 */
const webRoot = join(repo, 'apps/web');

/**
 * Finds the Cloudflare Vite plugin that Alchemy injects. It is a dependency of
 * `@alchemy.run/cloudflare` and sits next to it in the package store.
 */
function alchemyCloudflarePlugin() {
  const alchemy = realpathSync(join(repo, 'apps/cli/node_modules/@alchemy.run/cloudflare'));
  const runtime = join(dirname(alchemy), 'cloudflare-runtime');
  const manifest = createRequire(join(runtime, 'package.json'))('./package.json');
  return join(runtime, manifest.exports['./vite'].import);
}

/**
 * Cloudflare Vite plugin factory resolved from Alchemy's runtime package.
 */
const plugin = (await import(pathToFileURL(alchemyCloudflarePlugin()).href)).default;

/**
 * Vite module resolved from `apps/web`.
 */
const vite = await import(
  pathToFileURL(createRequire(join(webRoot, 'package.json')).resolve('vite')).href
);

// Tells the app's own Vite config (if it ever adds the plugin itself) to stand down, as Alchemy
// does.
process.env.ALCHEMY_CLOUDFLARE_VITE_INJECTED = '1';
process.chdir(webRoot);

/**
 * Builds apps/web/dist with the Cloudflare plugin Alchemy injects at deployment. Keep the
 * compatibility settings in sync with apps/cli/src/stack/stack.ts.
 */
const builder = await vite.createBuilder(
  {
    root: webRoot,
    plugins: [
      plugin({ compatibilityDate: compatibility.date, compatibilityFlags: compatibility.flags }),
    ],
    logLevel: 'warn',
  },
  null,
);
await builder.buildApp();
process.stdout.write(`Built the dashboard Worker in ${join(webRoot, 'dist')}\n`);
