import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // A committed `.only` must fail the run instead of silently skipping tests.
    allowOnly: false,
    environment: 'node',
    projects: [
      { extends: true, test: { name: 'unit', include: ['tests/unit/**/*.test.ts'] } },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.ts'],
          globalSetup: ['tests/integration/globalSetup.ts'],
          // The files share one cluster and its cluster-wide roles.
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
