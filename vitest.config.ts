import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // A committed `.only` must fail the run instead of silently skipping tests.
    allowOnly: false,
  },
});
