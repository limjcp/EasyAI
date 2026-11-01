/**
 * Hermetic `ggml-rpc-server` stub for the server pipeline e2e (Task 5).
 *
 * Models only what the control plane and privacy assertions observe: argv
 * parsing, a TCP listener on `-p`, and a byte recording of everything a client
 * sends. The real binary takes no model file, so this fixture has no `-m`
 * handling either.
 */
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:net';

const args = process.argv.slice(2);

function flag(name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

if (process.env.STUB_RPC_ARGS_FILE) {
  appendFileSync(process.env.STUB_RPC_ARGS_FILE, `${JSON.stringify(args)}\n`);
}

const bytesFile = process.env.STUB_RPC_BYTES_FILE;
const port = Number(flag('-p'));

if (process.env.STUB_RPC_NO_LISTEN === '1') {
  // Stay alive without listening so a readiness wait can expire.
  setInterval(() => {}, 1_000);
} else {
  const server = createServer((socket) => {
    socket.on('data', (chunk) => {
      if (bytesFile) {
        // Synchronous append keeps the e2e's post-run assertion race-free.
        appendFileSync(bytesFile, chunk);
      }
    });
    socket.on('error', () => socket.destroy());
  });
  server.listen(port, '127.0.0.1');
}
