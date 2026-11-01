#!/usr/bin/env node
/**
 * Stub sidecar for the Task 4 lifecycle tests.
 *
 * Implements the exact Task 3 wire protocol the core depends on:
 * - prints `EASYAI_STATUS_PORT=<port>` on stdout once listening,
 * - serves only `GET /status` on 127.0.0.1 with the launch bearer token,
 * - stops gracefully on the desktop core's `shutdown` stdin line.
 *
 * Modes:
 * - `--exit-immediately`      exit 1 before opening the listener (crash loop)
 * - `--ignore-stdin`          do not honour the graceful channel (hard-kill)
 * - `--spawn-log <file>`      append one line per launch (restart counting);
 *                             each line also records whether `ENROLL_TOKEN`
 *                             was present in that launch's environment (C-1)
 * - `--marker <file>`         write how the process stopped (`graceful`)
 * - `--env-dump <file>`       dump the core-owned env for assertions
 */
import { appendFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

const args = process.argv.slice(2);
const hasFlag = (flag) => args.includes(flag);
const valueOf = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};

const spawnLog = valueOf('--spawn-log');
if (spawnLog) {
  const enroll = process.env.ENROLL_TOKEN ? 'present' : 'absent';
  appendFileSync(spawnLog, `spawn enroll=${enroll}\n`);
}

const envDump = valueOf('--env-dump');
if (envDump) {
  writeFileSync(
    envDump,
    JSON.stringify({
      BACKEND: process.env.BACKEND ?? null,
      DEVICE_KEY_PATH: process.env.DEVICE_KEY_PATH ?? null,
      SIDECAR_CONTROL_STDIN: process.env.SIDECAR_CONTROL_STDIN ?? null,
      SIDECAR_STATUS_TOKEN: process.env.SIDECAR_STATUS_TOKEN ?? null,
    }),
  );
}

if (hasFlag('--exit-immediately')) {
  process.exit(1);
}

const marker = valueOf('--marker');
const token = process.env.SIDECAR_STATUS_TOKEN ?? '';
let stopping = false;

const server = createServer((request, response) => {
  const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
  if (pathname !== '/status' || request.method !== 'GET') {
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end('{"error":{"code":"NOT_FOUND"}}');
    return;
  }
  if (request.headers.authorization !== `Bearer ${token}`) {
    response.writeHead(401, { 'content-type': 'application/json' });
    response.end('{"error":{"code":"UNAUTHORIZED"}}');
    return;
  }
  response.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(
    JSON.stringify({
      state: process.env.STUB_STATE ?? 'IDLE',
      jobsCompleted: 7,
      tokensProduced: 11,
      uptimeMs: Math.round(process.uptime() * 1000),
    }),
  );
});

server.listen(0, '127.0.0.1', () => {
  process.stdout.write(`EASYAI_STATUS_PORT=${server.address().port}\n`);
});

function stop(how) {
  if (stopping) return;
  stopping = true;
  if (marker) writeFileSync(marker, how);
  server.close(() => process.exit(0));
  // A stray keep-alive socket must not delay teardown.
  server.closeAllConnections();
}

process.on('SIGTERM', () => stop('signal'));
process.on('SIGINT', () => stop('signal'));
process.on('SIGBREAK', () => stop('signal'));

if (!hasFlag('--ignore-stdin')) {
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim().toLowerCase() === 'shutdown') stop('graceful');
    }
  });
  process.stdin.resume();
}
