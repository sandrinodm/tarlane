import { defineConfig } from 'vitest/config';

/**
 * Longest a test or hook may take: 15 minutes, for the suite build and large layers.
 */
const TIMEOUT_MS = 15 * 60 * 1000;

export default defineConfig({
  test: {
    include: ['e2e/**/*.spec.ts'],
    testTimeout: TIMEOUT_MS,
    hookTimeout: TIMEOUT_MS,
  },
});
