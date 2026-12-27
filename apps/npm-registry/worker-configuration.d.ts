// Workers runtime declarations come from the pinned @cloudflare/workers-types package.
type RegistryBindings = import('./src/env.ts').Env;

declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import('./src/index');
  }

  interface Env extends RegistryBindings {}
}

interface Env extends Cloudflare.Env {}
