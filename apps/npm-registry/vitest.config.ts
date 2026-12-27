import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { compatibility, npmLimits } from '@tarlane/workers/defaults';
import { defineConfig } from 'vitest/config';

if (
  !Object.hasOwn(process.env, 'OIDC_REPLAY_HASH_SECRET') ||
  !process.env.OIDC_REPLAY_HASH_SECRET
) {
  process.env.OIDC_REPLAY_HASH_SECRET = 'test-oidc-replay-hash-secret';
}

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
            NPM_REGISTRY_PUBLIC_URL: 'https://npm.tarlane.example.com',
            OIDC_AUDIENCE: 'npm:npm.tarlane.example.com',
            OIDC_REPLAY_HASH_SECRET: 'test-oidc-replay-hash-secret',
            ...npmLimits,
            PRIVATE_NOT_FOUND_MODE: 'hide',
            REGISTRY_REQUIRE_AUTH: 'true',
            TEST_MIGRATIONS: migrations,
          },
        },
      };
    }),
  ],
  test: {
    env: { TARLANE_NATIVE_R2_ABORT: process.env.TARLANE_NATIVE_R2_ABORT ?? '0' },
    // Bundle semver's circular CommonJS imports as the Worker build does. Loading
    // Range and Comparator separately in workerd leaves Comparator uninitialized.
    deps: { optimizer: { ssr: { enabled: true, include: ['@tarlane/npm > semver'] } } },
    setupFiles: ['./src/test/upstream-dns.ts'],
    // Vitest 5's filesystem module cache crashes the Workers pool when a
    // second test file loads the full app module graph.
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
