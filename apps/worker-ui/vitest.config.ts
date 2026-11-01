import { defineConfig } from 'vitest/config';

// Frontend tests are pure modules (policy translation, diagnostics redaction)
// with no DOM or Tauri dependency, so they run in the default Node
// environment. Keeping the include narrow avoids scanning `src-tauri/target`.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
