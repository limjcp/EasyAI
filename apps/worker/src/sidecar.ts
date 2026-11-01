import { runMain } from './index.js';

/**
 * Single-file sidecar entrypoint (native worker app, Task 6).
 *
 * The desktop app ships `apps/worker` as one executable produced by
 * `apps/worker-ui/scripts/bundle-sidecar.mjs` (esbuild bundle + Node SEA). A
 * bundled executable has no `process.argv[1]` source path, so `index.ts`'s
 * CLI entrypoint check cannot fire; this module calls the same `runMain`
 * directly. Behaviour is otherwise identical: env config, status endpoint,
 * stdin control channel, and signal handling all come from `index.ts`.
 */
runMain();
