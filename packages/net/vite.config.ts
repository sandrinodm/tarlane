import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    environment: 'node',
    // @effect/vitest imports `vitest`; processing it through Vite lets it share the runner of `vite-plus/test`.
    server: { deps: { inline: ['@effect/vitest'] } },
  },
});
