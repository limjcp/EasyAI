import { defineConfig } from 'vitest/config';

// The packaged-sidecar e2e is a single orchestrated scenario: it runs one
// Postgres/Redis-backed server, one supervisor harness, and (for the C-1
// restart case) deliberately kills the sidecar. Tests share that state and run
// in order, so this config is intentionally not parallel.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['e2e/**/*.test.ts'],
    testTimeout: 180_000,
    hookTimeout: 180_000,
    fileParallelism: false,
    pool: 'forks',
    maxWorkers: 1,
    minWorkers: 1,
    sequence: { concurrent: false },
  },
});
