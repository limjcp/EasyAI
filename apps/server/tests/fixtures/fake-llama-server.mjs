/**
 * Hermetic `llama-server` stub for the server pipeline e2e (Task 5).
 *
 * Speaks the two endpoints `LlamacppBackend` needs (`GET /health` and the SSE
 * `POST /completion` stream) and mimics the one RPC fact the e2e depends on:
 * a real `llama-server` cannot load if a `--rpc` backend address is not
 * dialable. With `STUB_LLAMA_REQUIRE_RPC=1` the stub probes every `--rpc`
 * address before it starts listening and exits non-zero when one is dead, so
 * the worker's `start()` fails closed (no health endpoint => no fake success).
 *
 * When the peers are reachable it also dials each one and writes a fixed
 * handshake. The RPC stub records received bytes, which lets the privacy
 * assertion distinguish "never connected" from "connected, never saw the
 * prompt". No prompt text is ever sent over the RPC side.
 */
import { createConnection } from 'node:net';
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);

function flag(name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const RPC_HANDSHAKE =
  process.env.STUB_LLAMA_RPC_HANDSHAKE ?? 'ggml-rpc-test-handshake';

if (process.env.STUB_LLAMA_ARGS_FILE) {
  writeFileSync(process.env.STUB_LLAMA_ARGS_FILE, JSON.stringify(args));
}

const port = Number(flag('--port'));
const rpcFlag = flag('--rpc');
const peers =
  rpcFlag === undefined
    ? []
    : rpcFlag
        .split(',')
        .map((peer) => peer.trim())
        .filter((peer) => peer.length > 0);

function parsePeer(peer) {
  const index = peer.lastIndexOf(':');
  if (index <= 0) {
    return null;
  }
  const host = peer.slice(0, index).replace(/^\[|\]$/g, '');
  const peerPort = Number(peer.slice(index + 1));
  return Number.isSafeInteger(peerPort) && peerPort > 0
    ? { host, port: peerPort }
    : null;
}

function probe(peer, timeoutMs) {
  const target = parsePeer(peer);
  if (target === null) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const socket = createConnection(target);
    const finish = (ok) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/** Best-effort protocol-shaped dial; sends a fixed handshake, never the prompt. */
function handshake(peer) {
  const target = parsePeer(peer);
  if (target === null) {
    return;
  }
  try {
    const socket = createConnection(target);
    socket.once('connect', () => {
      socket.write(RPC_HANDSHAKE);
      socket.end();
    });
    socket.on('error', () => socket.destroy());
  } catch {
    // The handshake is observational only; startup readiness is the probe.
  }
}

const requireRpc = process.env.STUB_LLAMA_REQUIRE_RPC === '1';
if (requireRpc && peers.length > 0) {
  const timeoutMs = Number(process.env.STUB_LLAMA_RPC_CONNECT_TIMEOUT_MS ?? '2000');
  let reachable = true;
  for (const peer of peers) {
    if (!(await probe(peer, timeoutMs))) {
      reachable = false;
      break;
    }
  }
  if (!reachable) {
    // Simulate slow real-world startup before reporting the dead peer. The e2e
    // needs the control plane to enter streaming before the worker rejects.
    const failDelayMs = Number(process.env.STUB_LLAMA_RPC_FAIL_DELAY_MS ?? '0');
    await sleep(failDelayMs);
    process.stderr.write('rpc peer unreachable\n');
    process.exit(1);
  }
}

const content = process.env.STUB_LLAMA_CONTENT ?? 'Hello from the stub llama server';
const pieces = process.env.STUB_LLAMA_PIECES
  ? JSON.parse(process.env.STUB_LLAMA_PIECES)
  : [content];
const delayMs = Number(process.env.STUB_LLAMA_DELAY_MS ?? '0');
const holdOpen = process.env.STUB_LLAMA_HOLD === '1';

const server = createServer((request, response) => {
  if (request.method === 'GET' && request.url === '/health') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ status: 'ok' }));
    return;
  }

  if (request.method === 'POST' && request.url === '/completion') {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      if (process.env.STUB_LLAMA_BODY_FILE) {
        writeFileSync(process.env.STUB_LLAMA_BODY_FILE, body);
      }
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = null;
      }
      if (
        parsed === null ||
        parsed.stream !== true ||
        typeof parsed.prompt !== 'string'
      ) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'bad request' }));
        return;
      }

      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });

      let index = 0;
      const send = () => {
        if (response.destroyed) {
          return;
        }
        if (index < pieces.length) {
          response.write(
            `data: ${JSON.stringify({ content: pieces[index] })}\n\n`,
          );
          index += 1;
          setTimeout(send, delayMs);
          return;
        }
        if (holdOpen) {
          return;
        }
        response.write('data: [DONE]\n\n');
        response.end();
      };
      setTimeout(send, delayMs);
    });
    return;
  }

  response.writeHead(404, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ error: 'not found' }));
});

server.listen(port, '127.0.0.1', () => {
  for (const peer of peers) {
    handshake(peer);
  }
});
