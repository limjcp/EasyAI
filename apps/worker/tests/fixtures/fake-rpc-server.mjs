/**
 * Stub `ggml-rpc-server` for worker tests (Task 4).
 *
 * Models only what the worker observes: argv parsing, a TCP listener on `-p`,
 * and the "unknown device" CUDA-load failure the spike saw (the worker retries
 * without `-d`). It takes no model file — the real binary has no `-m` flag.
 */
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';

const args = process.argv.slice(2);

function flag(name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

if (process.env.STUB_RPC_ARGS_FILE) {
  appendFileSync(process.env.STUB_RPC_ARGS_FILE, `${JSON.stringify(args)}\n`);
}

const device = flag('-d');
const port = Number(flag('-p'));

const marker = process.env.STUB_RPC_DEVICE_MARKER;
if (
  device &&
  process.env.STUB_RPC_UNKNOWN_DEVICE_ONCE === '1' &&
  marker &&
  !existsSync(marker)
) {
  writeFileSync(marker, '1');
  process.stderr.write(`unknown device: ${device}\n`);
  process.exit(1);
}

if (process.env.STUB_RPC_NO_LISTEN === '1') {
  // Stay alive without listening so the worker's TCP wait expires.
  setInterval(() => {}, 1_000);
} else {
  const server = createServer((socket) => socket.end());
  server.listen(port, '127.0.0.1');
}
