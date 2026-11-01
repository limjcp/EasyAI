import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SupervisorHarness, type ControlStatus } from './support/harness.js';
import {
  DB_FIXTURE,
  HARNESS_BIN,
  SIDECAR_BIN,
  TSX_CLI,
  lastJsonLine,
  runServerScript,
  sleep,
  startServer,
  type ServerHandle,
} from './support/processes.js';

/**
 * Packaged sidecar vs dev control plane (native worker app, Task 6).
 *
 * This drives the real pipeline the app uses:
 *
 *   packaged `easyai-worker.exe` (Node SEA)
 *     → real `easyai-worker-core` supervisor over `supervisor_harness`
 *     → real dev control plane (`src/server.ts`, WORKER_EXECUTED_JOBS=true)
 *     → migrated Postgres + Redis → completed chat completion + billed tokens
 *
 * It also pins the two carry-overs from the Task 5 review:
 * - C-1: an abrupt (`kill -9`) sidecar death restarts WITHOUT replaying the
 *   single-use enroll token and resumes via the persisted refresh token;
 * - pause/resume: no new poll requests or heartbeats while paused, then the
 *   resumed process becomes schedulable again.
 *
 * Prerequisites (checked with actionable messages):
 * - Postgres + Redis running (DATABASE_URL/REDIS_URL below), migrated DB;
 * - `pnpm --filter @easyai/worker-ui bundle:sidecar`;
 * - `pnpm --filter @easyai/worker-ui build:e2e-harness` (or test:e2e:full).
 *
 * The one-stage e2e model/plan is created by the DB fixture. The desktop app
 * supervises a single sidecar, whereas the seeded m27 plan needs three workers.
 */

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5433/easyai';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const BASE_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  DATABASE_URL,
  REDIS_URL,
  NODE_ENV: 'test',
  ALLOW_SEED_ENROLL_TOKENS: 'true',
  REDIS_ALLOW_MEMORY_FALLBACK: 'false',
};

interface Setup {
  userId: string;
  apiKeySecret: string;
  modelKey: string;
  modelId: string;
  planId: string;
  accountId: string;
  initialUnits: number;
}

interface Ledger {
  availableUnits: number | null;
  reservedUnits: number | null;
  jobStatus: string | null;
  usageMetrics: { outputTokens?: number } | null;
  transactions: Array<{ type: string; amountUnits: number }>;
}

interface WorkerRow {
  status: string | null;
  lastSeenAt: string | null;
  revokedAt: string | null;
}

interface ChatResponse {
  status: number;
  body: Record<string, unknown>;
}

let server: ServerHandle | null = null;
let harness: SupervisorHarness | null = null;
let setup: Setup | null = null;
let handle = '';
let workerId = '';
let tempRoot = '';
let dataDir = '';
const trackedJobs: string[] = [];

function requireSetup(): Setup {
  if (!setup) {
    throw new Error('e2e setup did not run');
  }
  return setup;
}

function fixtureJson<T>(mode: string, args: string[]): T {
  const result = runServerScript(DB_FIXTURE, [mode, ...args], BASE_ENV);
  return JSON.parse(lastJsonLine(result.stdout)) as T;
}

async function waitFor<T>(
  probe: () => Promise<T | null | undefined | false>,
  label: string,
  timeoutMs: number,
  intervalMs = 100,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) {
        return value;
      }
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `timed out waiting for ${label}${lastError ? `: ${String(lastError)}` : ''}`,
  );
}

async function logs(dataDirPath: string): Promise<Array<{ file: string; text: string }>> {
  const logsDir = path.join(dataDirPath, 'logs');
  const names = await readdir(logsDir).catch(() => [] as string[]);
  const files = names.filter((name) => name.endsWith('.log')).sort();
  return Promise.all(
    files.map(async (file) => ({
      file,
      text: await readFile(path.join(logsDir, file), 'utf8'),
    })),
  );
}

async function logText(dataDirPath: string): Promise<string> {
  return (await logs(dataDirPath)).map((entry) => entry.text).join('\n');
}

async function waitForState(
  harnessClient: SupervisorHarness,
  id: string,
  wanted: string[],
  timeoutMs = 60_000,
): Promise<void> {
  try {
    await waitFor(
      async () => {
        const view = await harnessClient.status(id);
        if (view.state === 'ERROR') {
          const control = await harnessClient.control(id);
          throw new Error(
            `sidecar entered ERROR after ${control.attempts} launch(es): ${control.lastError ?? 'unknown'}\n` +
              (await logText(dataDir)).slice(-4_000),
          );
        }
        return wanted.includes(view.state) ? view : null;
      },
      `sidecar state ${wanted.join('|')}`,
      timeoutMs,
    );
  } catch (error) {
    const control = await harnessClient.control(id).catch(() => null);
    throw new Error(
      `${String(error)}\ncontrol=${JSON.stringify(control)}\nlogs:\n${(
        await logText(dataDir)
      ).slice(-4_000)}`,
    );
  }
}

async function chat(apiKey: string, modelKey: string): Promise<ChatResponse> {
  if (!server) {
    throw new Error('server is not running');
  }
  const response = await fetch(`${server.url}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: modelKey,
      messages: [{ role: 'user', content: `e2e-${randomUUID()}` }],
      max_tokens: 64,
    }),
    signal: AbortSignal.timeout(60_000),
  });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

/** Counts real poll requests observed by Fastify's request logger. */
function countPolls(output: string): number {
  return (output.match(/"url":"\/v1\/worker\/assignments"/g) ?? []).length;
}

async function readWorker(): Promise<WorkerRow> {
  return fixtureJson<WorkerRow>('worker', [workerId]);
}

beforeAll(async () => {
  if (!existsSync(SIDECAR_BIN)) {
    throw new Error(
      `packaged sidecar not found at ${SIDECAR_BIN}. Run \`pnpm --filter @easyai/worker-ui bundle:sidecar\`.`,
    );
  }
  if (!existsSync(HARNESS_BIN)) {
    throw new Error(
      `supervisor harness not found at ${HARNESS_BIN}. Run \`pnpm --filter @easyai/worker-ui build:e2e-harness\`.`,
    );
  }
  if (!existsSync(TSX_CLI)) {
    throw new Error(`server tsx CLI not found at ${TSX_CLI}; run pnpm install.`);
  }

  // 1. Migrate + seed the dev database exactly as the plan requires.
  runServerScript('src/db/migrate.ts', [], BASE_ENV);
  runServerScript('src/db/seed.ts', [], BASE_ENV);

  const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  setup = JSON.parse(
    lastJsonLine(runServerScript(DB_FIXTURE, ['setup', runId], BASE_ENV).stdout),
  ) as Setup;

  // 2. Launch the real control plane in worker-executed mode.
  server = await startServer({ ...BASE_ENV, WORKER_EXECUTED_JOBS: 'true' });

  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'easyai-worker-ui-e2e-'));
  dataDir = path.join(tempRoot, 'EasyAI');
  await mkdir(dataDir, { recursive: true });
  // The UI writes this through savePolicy; the core's spawn reads it as the
  // gate input and the UI translates it to the sidecar env.
  await writeFile(
    path.join(dataDir, 'policy.json'),
    `${JSON.stringify(
      {
        enabled: true,
        backend: 'canned',
        vramBudgetMiB: 2_000,
        modelStorageQuotaBytes: 0,
        idleOnlyMinutes: 0,
        autostart: false,
      },
      null,
      2,
    )}\n`,
  );

  // 3. Run the packaged sidecar under the real supervisor core.
  harness = new SupervisorHarness(HARNESS_BIN);
  handle = await harness.spawnSidecar({
    program: SIDECAR_BIN,
    dataDir,
    maxRestarts: 5,
    backoffBaseMs: 250,
    backoffMaxMs: 1_000,
    env: {
      // policyToEnv() output for the policy above.
      BACKEND: 'canned',
      CONTROL_PLANE_URL: server.url,
      WORKER_MODELS: setup.modelKey,
      WORKER_VRAM_MB: '2000',
      MODEL_CACHE_QUOTA_BYTES: '0',
      // Deliberately bogus: the core must force DEVICE_KEY_PATH into the app
      // data dir, so the real file must land next to policy.json.
      DEVICE_KEY_PATH: path.join(tempRoot, 'must-not-be-used', 'device-key.json'),
      // The one operator-supplied single-use credential.
      ENROLL_TOKEN: 'seed-enroll-worker-1',
    },
  });

  await waitForState(harness, handle, ['IDLE']);
  workerId = await waitFor(
    async () => {
      const text = await logText(dataDir);
      return /\[worker\] registered ([0-9a-f-]{36})/.exec(text)?.[1] ?? null;
    },
    'the worker registration log line',
    15_000,
  );
  // Registration alone is not schedulable: the server needs the first
  // heartbeat (capabilities precede it). Waiting here removes a race between
  // the log line above and the e2e's first chat request.
  await waitFor(
    async () => {
      const row = await readWorker();
      return row.lastSeenAt !== null ? row : null;
    },
    'the first worker heartbeat',
    20_000,
  );
}, 300_000);

afterAll(async () => {
  await harness?.close().catch(() => undefined);
  await server?.stop().catch(() => undefined);
  try {
    if (setup) {
      const cleanupPath = path.join(os.tmpdir(), `easyai-e2e-cleanup-${randomUUID()}.json`);
      await writeFile(
        cleanupPath,
        JSON.stringify({
          userId: setup.userId,
          modelId: setup.modelId,
          planId: setup.planId,
          workerIds: workerId ? [workerId] : [],
          jobIds: trackedJobs,
        }),
      );
      runServerScript(DB_FIXTURE, ['cleanup', cleanupPath], BASE_ENV);
      await rm(cleanupPath, { force: true });
    }
  } finally {
    if (tempRoot) {
      await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}, 120_000);

describe('packaged worker sidecar against the dev control plane', () => {
  it('completes a chat job with the packaged binary and bills the output', async () => {
    const current = requireSetup();
    const response = await chat(current.apiKeySecret, current.modelKey);

    expect(response.status).toBe(200);
    expect(response.body.status).toBe('completed');
    expect(response.body.output).toBe('Hello from the mock executor');
    expect(response.body.usage).toMatchObject({ completion_tokens: 5 });
    const jobId = response.body.jobId;
    expect(jobId).toEqual(expect.any(String));
    trackedJobs.push(jobId as string);

    // Packaging fidelity: the SEA binary wrote the device key where the core
    // forced it, not where the caller's env pointed.
    expect(existsSync(path.join(dataDir, 'device-key.json'))).toBe(true);
    expect(
      existsSync(path.join(tempRoot, 'must-not-be-used', 'device-key.json')),
    ).toBe(false);
    expect(await logText(dataDir)).toContain('[worker] registered');

    const ledger = fixtureJson<Ledger>('ledger', [
      jobId as string,
      current.accountId,
    ]);
    expect(ledger.jobStatus).toBe('COMPLETED');
    expect(ledger.usageMetrics).toMatchObject({ outputTokens: 5 });
    expect(ledger.availableUnits).toBe(current.initialUnits - 5);
    expect(ledger.reservedUnits).toBe(0);
    expect(ledger.transactions).toEqual(
      expect.arrayContaining([
        { type: 'HOLD_RELEASE', amountUnits: expect.any(Number) },
        { type: 'USAGE', amountUnits: -5 },
      ]),
    );
  });

  it('restarts after kill -9 without replaying the enroll token (C-1)', async () => {
    const current = requireSetup();
    if (!harness || !server) {
      throw new Error('e2e harness did not start');
    }

    const before = await harness.control(handle);
    expect(before.pid).toEqual(expect.any(Number));
    const beforeSeen = (await readWorker()).lastSeenAt;
    expect(beforeSeen).toEqual(expect.any(String));

    // Hard kill, equivalent to `kill -9`: TerminateProcess on Windows.
    process.kill(before.pid as number, 'SIGKILL');

    const restarted = await waitFor<ControlStatus>(
      async () => {
        const control = await harness!.control(handle);
        return control.pid !== null && control.pid !== before.pid ? control : null;
      },
      'the supervisor to respawn the sidecar',
      30_000,
    );
    expect(restarted.attempts).toBe(before.attempts + 1);
    expect(restarted.restarts).toBeGreaterThanOrEqual(before.restarts + 1);
    expect(restarted.logPath).not.toBe(before.logPath);

    // Status IDLE is published before the session bootstrap, so wait for the
    // actual resume line and then for a heartbeat newer than the kill.
    await waitFor(
      async () => {
        const text = await readFile(restarted.logPath as string, 'utf8').catch(
          () => '',
        );
        return text.includes('[worker] resumed the saved device session')
          ? text
          : null;
      },
      'the restarted sidecar to resume its saved session',
      20_000,
    );
    await waitFor(
      async () => {
        const row = await readWorker();
        return row.lastSeenAt !== null && row.lastSeenAt > (beforeSeen as string)
          ? row
          : null;
      },
      'the restarted worker heartbeat',
      20_000,
    );

    const restartLog = await readFile(restarted.logPath as string, 'utf8');
    expect(restartLog).toContain('[worker] resumed the saved device session');
    expect(restartLog).not.toContain('[worker] registered ');
    expect(restartLog.toLowerCase()).not.toContain('enroll_token');
    expect(restartLog.toLowerCase()).not.toContain('already been consumed');

    // Heartbeat/poll loop is live again: a new job completes on the restarted
    // process (same persisted refresh session, no enroll token).
    const response = await chat(current.apiKeySecret, current.modelKey);
    expect(response.status).toBe(200);
    expect(response.body.status).toBe('completed');
    trackedJobs.push(response.body.jobId as string);
  });

  it('pauses without new polls/heartbeats and resumes through refresh (pause/resume)', async () => {
    const current = requireSetup();
    if (!harness || !server) {
      throw new Error('e2e harness did not start');
    }

    const running = await harness.control(handle);
    expect(running.pid).toEqual(expect.any(Number));

    await harness.pause(handle, 3_000);
    const paused = await harness.status(handle);
    expect(paused.state).toBe('PAUSED');
    expect((await harness.control(handle)).pid).toBeNull();

    // No new server-side poll requests: Fastify logs each request URL.
    const pollsAtPause = countPolls(server.output());
    expect(pollsAtPause).toBeGreaterThan(0);
    await sleep(3_000);
    expect(countPolls(server.output())).toBe(pollsAtPause);

    // No heartbeats either: workers.last_seen_at must stop advancing.
    const seenAtPause = (await readWorker()).lastSeenAt;
    expect(seenAtPause).toEqual(expect.any(String));
    await sleep(13_000); // heartbeat freshness window is 15 s
    expect((await readWorker()).lastSeenAt).toBe(seenAtPause);

    // The paused worker is ineligible, so a queued job fails closed at the
    // scheduler instead of reaching a sidecar that is not polling.
    const rejected = await chat(current.apiKeySecret, current.modelKey);
    expect(rejected.status).toBe(503);
    expect(rejected.body).toEqual({ error: { code: 'NO_CAPACITY' } });

    // Resume is a new launch of the same supervisor: the enroll token was
    // already used, so it must resume via the stored refresh token.
    await harness.resume(handle);
    const resumed = await waitFor<ControlStatus>(
      async () => {
        const control = await harness!.control(handle);
        if (
          control.pid === null ||
          control.pid === running.pid ||
          control.logPath === null
        ) {
          return null;
        }
        const text = await readFile(control.logPath, 'utf8').catch(() => '');
        return text.includes('[worker] resumed the saved device session')
          ? control
          : null;
      },
      'the resumed sidecar to restore its saved session',
      20_000,
    );

    // Heartbeat returns: freshness makes the worker schedulable again.
    await waitFor(
      async () => {
        const row = await readWorker();
        return row.lastSeenAt !== null && row.lastSeenAt > (seenAtPause as string)
          ? row
          : null;
      },
      'the resumed worker heartbeat',
      20_000,
    );
    const resumedLog = await readFile(resumed.logPath as string, 'utf8');
    expect(resumedLog).toContain('[worker] resumed the saved device session');

    const response = await chat(current.apiKeySecret, current.modelKey);
    expect(response.status).toBe(200);
    expect(response.body.status).toBe('completed');
    trackedJobs.push(response.body.jobId as string);
  });
});
