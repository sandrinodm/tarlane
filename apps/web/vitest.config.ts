import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite-plus';

export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      'cloudflare:workers': fileURLToPath(
        new URL('./src/test/cloudflare-workers.mock.ts', import.meta.url),
      ),
    },
  },
  test: {
    environment: 'node',
    passWithNoTests: true,
    // @effect/vitest imports `vitest`; processing it through Vite lets it share the runner of `vite-plus/test`.
    server: { deps: { inline: ['@effect/vitest'] } },
  },
});
