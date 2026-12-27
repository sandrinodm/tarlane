import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { compatibility, dockerLimits } from '@tarlane/workers/defaults';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      const migrations = await readD1Migrations('../../packages/db/src/migrations');
      return {
        main: './src/index.ts',
        miniflare: {
          compatibilityDate: compatibility.date,
          compatibilityFlags: compatibility.flags,
          d1Databases: ['DB'],
          r2Buckets: ['BUCKET'],
          bindings: {
            DOCKER_REGISTRY_PUBLIC_URL: 'https://docker.tarlane.example.com',
            DOCKER_REGISTRY_SERVICE: 'docker.tarlane.example.com',
            DOCKER_REQUIRE_AUTH: 'true',
            DOCKER_ENABLE_DELETE: 'false',
            ...dockerLimits,
            TEST_MIGRATIONS: migrations,
          },
        },
      };
    }),
  ],
  test: {
    include: ['src/**/*.spec.ts'],
    env: { TARLANE_NATIVE_R2_ABORT: process.env.TARLANE_NATIVE_R2_ABORT ?? '0' },
    // Vitest 5's filesystem module cache crashes the Workers pool when a
    // second test file loads a large app module graph.
    fsModuleCache: false,
    coverage: {
      provider: 'istanbul',
      thresholds: {
        statements: 85,
        branches: 75,
        functions: 85,
        lines: 85,
      },
    },
  },
});
