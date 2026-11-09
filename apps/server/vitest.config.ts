import { defineConfig } from 'vitest/config';

// Server integration tests share one Postgres database. Several public-status
// assertions read global aggregates, so parallel test files can delete rows
// between a before/after snapshot pair. Serialize files to keep those
// integration tests deterministic; unit-level parallelism is not lost within
// a single file's sequential test order.
export default defineConfig({
  test: {
    fileParallelism: false,
  },
});
