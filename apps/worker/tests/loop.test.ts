import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CannedBackend,
  SubprocessBackend,
  type InferenceBackend,
  type TokenChunk,
} from '../src/backend.js';
import {
  WorkerClient,
  WorkerHttpError,
  type AcceptResult,
  type AssignmentSummary,
  type CapabilitiesReport,
  type HardwareSample,
} from '../src/client.js';
import { loadConfig, type WorkerConfig } from '../src/config.js';
import { runWorker, type WorkerLogger, type WorkerLoopClient } from '../src/index.js';

/**
 * Worker loop + protocol client tests (worker-execution plan, Task 4).
 *
 * The loop tests drive `runWorker` with a stub client and a real backend so the
 * call order and token payload are asserted without any control-plane
 * infrastructure. The client tests stub `fetch`; they never reach a network.
 * Prompt text is compared in memory only and is never logged.
 */

const ASSIGNMENT_ID = '11111111-1111-4111-8111-111111111111';
const JOB_ID = '22222222-2222-4222-8222-222222222222';

const silentLogger: WorkerLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'easyai-worker-test-'));
  tempDirs.push(dir);
  return dir;
}

async function testConfig(
  overrides: Partial<WorkerConfig> = {},
): Promise<WorkerConfig> {
  const dir = await tempDir();
  return {
    controlPlaneUrl: 'http://127.0.0.1:1',
    enrollToken: 'seed-enroll-test',
    deviceKeyPath: path.join(dir, 'device-key.json'),
    backend: 'canned',
    ...overrides,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

const assignment: AssignmentSummary = {
  assignmentId: ASSIGNMENT_ID,
  jobId: JOB_ID,
  stageIndex: 0,
  attempt: 1,
};

const acceptedResult: AcceptResult = {
  outcome: 'ACCEPTED',
  assignmentId: ASSIGNMENT_ID,
  jobId: JOB_ID,
  prompt: 'ignored prompt text',
  maxTokens: 64,
};

/**
 * Structural stand-in for `WorkerClient`. Every call is recorded in order so
 * the loop's protocol sequence can be asserted exactly.
 */
class StubClient implements WorkerLoopClient {
  readonly calls: string[] = [];
  readonly batches: TokenChunk[][] = [];
  readonly rejectReasons: string[] = [];
  readonly posted: TokenChunk[] = [];

  polls: AssignmentSummary[] = [];
  acceptResult: AcceptResult = acceptedResult;
  onComplete: (() => void) | null = null;
  onReject: (() => void) | null = null;

  private posting = false;
  overlapDetected = false;

  async register(): Promise<{ workerId: string }> {
    this.calls.push('register');
    return { workerId: 'worker-1' };
  }

  async reportCapabilities(_report: CapabilitiesReport): Promise<unknown> {
    this.calls.push('capabilities');
    return {};
  }

  async heartbeat(_sample: HardwareSample): Promise<unknown> {
    this.calls.push('heartbeat');
    return {};
  }

  async pollAssignments(): Promise<AssignmentSummary[]> {
    this.calls.push('poll');
    return this.polls.shift() ? [assignment] : [];
  }

  async accept(_assignmentId: string): Promise<AcceptResult> {
    this.calls.push('accept');
    return this.acceptResult;
  }

  async reject(_assignmentId: string, reason: string): Promise<unknown> {
    this.calls.push('reject');
    this.rejectReasons.push(reason);
    this.onReject?.();
    return { assignmentId: ASSIGNMENT_ID, status: 'REJECTED' };
  }

  async postTokens(
    _assignmentId: string,
    chunks: TokenChunk[],
  ): Promise<unknown> {
    if (this.posting) {
      this.overlapDetected = true;
    }
    this.posting = true;
    try {
      // Yield so a second concurrent post would be observable.
      await Promise.resolve();
      this.calls.push('tokens');
      this.batches.push([...chunks]);
      this.posted.push(...chunks);
      return { accepted: chunks.length };
    } finally {
      this.posting = false;
    }
  }

  async complete(_assignmentId: string): Promise<unknown> {
    this.calls.push('complete');
    this.onComplete?.();
    return { ok: true };
  }
}

describe('runWorker loop', () => {
  it('runs register → capabilities → poll → accept → tokens → complete', async () => {
    const client = new StubClient();
    const controller = new AbortController();
    client.onComplete = () => controller.abort();
    client.polls = [assignment];

    await runWorker(await testConfig(), new CannedBackend(), client, {
      signal: controller.signal,
      pollIntervalMs: 5,
      logger: silentLogger,
    });

    expect(client.calls).toEqual([
      'register',
      'capabilities',
      'heartbeat',
      'poll',
      'accept',
      'tokens',
      'complete',
    ]);
    // Canned output is exactly MOCK_TOKENS from
    // apps/server/src/jobs/mockExecutor.ts, in order.
    expect(client.posted).toEqual([
      { token: 'Hello', index: 0 },
      { token: 'from', index: 1 },
      { token: 'the', index: 2 },
      { token: 'mock', index: 3 },
      { token: 'executor', index: 4 },
    ]);
    expect(client.batches).toHaveLength(1);
  });

  it('rejects a stale accept result without generating or completing', async () => {
    const client = new StubClient();
    const controller = new AbortController();
    client.onReject = () => controller.abort();
    client.polls = [assignment];
    client.acceptResult = {
      outcome: 'NOT_ACCEPTED',
      statusCode: 409,
      code: 'ASSIGNMENT_NOT_READY',
    };

    await runWorker(await testConfig(), new CannedBackend(), client, {
      signal: controller.signal,
      pollIntervalMs: 5,
      logger: silentLogger,
    });

    expect(client.calls).toEqual([
      'register',
      'capabilities',
      'heartbeat',
      'poll',
      'accept',
      'reject',
    ]);
    expect(client.batches).toHaveLength(0);
    expect(client.rejectReasons).toHaveLength(1);
    expect(client.rejectReasons[0]).toContain('ASSIGNMENT_NOT_READY');
    expect(client.rejectReasons[0]!.length).toBeLessThanOrEqual(500);
  });

  it('posts token batches sequentially in chunks of at most 128', async () => {
    const client = new StubClient();
    const controller = new AbortController();
    client.onComplete = () => controller.abort();
    client.polls = [assignment];

    const tokenCount = 300;
    const streamingBackend: InferenceBackend = {
      async generate(_prompt, _opts, onToken) {
        for (let index = 0; index < tokenCount; index += 1) {
          onToken({ token: `t${index}`, index });
        }
      },
    };

    await runWorker(await testConfig(), streamingBackend, client, {
      signal: controller.signal,
      pollIntervalMs: 5,
      logger: silentLogger,
    });

    expect(client.overlapDetected).toBe(false);
    expect(client.batches.map((batch) => batch.length)).toEqual([128, 128, 44]);
    expect(client.posted).toHaveLength(tokenCount);
    expect(client.posted.map((chunk) => chunk.index)).toEqual(
      Array.from({ length: tokenCount }, (_unused, index) => index),
    );
    expect(client.calls).toContain('complete');
  });

  it('stops without rejecting or completing when shutdown aborts generation', async () => {
    const client = new StubClient();
    const controller = new AbortController();
    client.polls = [assignment];

    const abortingBackend: InferenceBackend = {
      generate(_prompt, { signal }, onToken) {
        onToken({ token: 'Hello', index: 0 });
        return new Promise<void>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              const error = new Error('generation aborted');
              error.name = 'AbortError';
              reject(error);
            },
            { once: true },
          );
          controller.abort();
        });
      },
    };

    await runWorker(await testConfig(), abortingBackend, client, {
      signal: controller.signal,
      pollIntervalMs: 5,
      logger: silentLogger,
    });

    expect(client.calls).toContain('accept');
    expect(client.calls).not.toContain('tokens');
    expect(client.calls).not.toContain('reject');
    expect(client.calls).not.toContain('complete');
  });
});

/** Stubs `fetch` with a queue of path-aware handlers. */
interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function fakeFetch(
  handler: (call: FetchCall) => Response | Promise<Response>,
): { fetch: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const call: FetchCall = {
        url: String(input),
        method: init?.method ?? 'GET',
        headers: { ...((init?.headers as Record<string, string>) ?? {}) },
        body:
          typeof init?.body === 'string' && init.body.length > 0
            ? JSON.parse(init.body)
            : undefined,
      };
      calls.push(call);
      return handler(call);
    },
  );
  return { fetch: fetchImpl as unknown as typeof fetch, calls };
}

async function registeredClient(
  fetchImpl: typeof fetch,
): Promise<WorkerClient> {
  const config = await testConfig();
  const client = new WorkerClient(config, {
    fetch: fetchImpl,
    requestTimeoutMs: 1_000,
  });
  return client;
}

describe('WorkerClient', () => {
  it('registers with protocol 1.0, the enroll token, and a generated device key', async () => {
    const config = await testConfig();
    const { fetch: fetchImpl, calls } = fakeFetch(() =>
      jsonResponse(
        {
          workerId: 'worker-1',
          sessionToken: 'session-1',
          refreshToken: 'refresh-1',
        },
        201,
      ),
    );
    const client = new WorkerClient(config, { fetch: fetchImpl });

    await expect(client.register()).resolves.toMatchObject({
      workerId: 'worker-1',
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://127.0.0.1:1/v1/worker/register');
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.headers['x-protocol-version']).toBe('1.0');
    expect(calls[0]!.body).toMatchObject({
      protocolVersion: '1.0',
      enrollToken: 'seed-enroll-test',
    });
    const devicePublicKey = (calls[0]!.body as { devicePublicKey: string })
      .devicePublicKey;
    expect(devicePublicKey).toContain('BEGIN PUBLIC KEY');

    const stored = JSON.parse(await readFile(config.deviceKeyPath, 'utf8')) as {
      publicKeyPem: string;
      privateKeyPem: string;
    };
    expect(stored.publicKeyPem).toBe(devicePublicKey);
    expect(stored.privateKeyPem).toContain('BEGIN PRIVATE KEY');
  });

  it('refreshes an expired session once, then retries the original call', async () => {
    let heartbeats = 0;
    let refreshes = 0;
    const { fetch: fetchImpl, calls } = fakeFetch((call) => {
      if (call.url.endsWith('/register')) {
        return jsonResponse(
          {
            workerId: 'worker-1',
            sessionToken: 'session-1',
            refreshToken: 'refresh-1',
          },
          201,
        );
      }
      if (call.url.endsWith('/session/refresh')) {
        refreshes += 1;
        return jsonResponse({
          sessionToken: 'session-2',
          refreshToken: 'refresh-2',
        });
      }
      if (call.url.endsWith('/heartbeat')) {
        heartbeats += 1;
        if (heartbeats === 1) {
          return jsonResponse({ error: { code: 'UNAUTHORIZED' } }, 401);
        }
        return jsonResponse({
          ok: true,
          workerId: 'worker-1',
          sessionId: 'session-row',
          heartbeatTtlSeconds: 30,
        });
      }
      throw new Error(`unexpected request: ${call.url}`);
    });

    const client = await registeredClient(fetchImpl);
    await client.register();
    await client.heartbeat({
      availableRamMb: 1024,
      availableVramMb: 0,
      gpuUtilization: 0,
      temperatureC: 0,
    });

    expect(refreshes).toBe(1);
    expect(heartbeats).toBe(2);
    const heartbeatCalls = calls.filter((call) =>
      call.url.endsWith('/heartbeat'),
    );
    expect(heartbeatCalls[0]!.headers.authorization).toBe('Bearer session-1');
    expect(heartbeatCalls[1]!.headers.authorization).toBe('Bearer session-2');
    const refreshCall = calls.find((call) =>
      call.url.endsWith('/session/refresh'),
    );
    expect(refreshCall!.body).toMatchObject({ refreshToken: 'refresh-1' });
  });

  it('never blind-retries token posts after a transport failure', async () => {
    let tokenRequests = 0;
    const { fetch: fetchImpl } = fakeFetch((call) => {
      if (call.url.endsWith('/register')) {
        return jsonResponse(
          {
            workerId: 'worker-1',
            sessionToken: 'session-1',
            refreshToken: 'refresh-1',
          },
          201,
        );
      }
      tokenRequests += 1;
      throw new TypeError('network down');
    });

    const client = await registeredClient(fetchImpl);
    await client.register();

    await expect(
      client.postTokens(ASSIGNMENT_ID, [{ token: 'once', index: 0 }]),
    ).rejects.toThrow();
    expect(tokenRequests).toBe(1);
  });

  it('maps a non-ACCEPTED accept response to a NOT_ACCEPTED outcome', async () => {
    const { fetch: fetchImpl } = fakeFetch((call) => {
      if (call.url.endsWith('/register')) {
        return jsonResponse(
          {
            workerId: 'worker-1',
            sessionToken: 'session-1',
            refreshToken: 'refresh-1',
          },
          201,
        );
      }
      return jsonResponse({ error: { code: 'ASSIGNMENT_NOT_READY' } }, 409);
    });

    const client = await registeredClient(fetchImpl);
    await client.register();

    await expect(client.accept(ASSIGNMENT_ID)).resolves.toEqual({
      outcome: 'NOT_ACCEPTED',
      statusCode: 409,
      code: 'ASSIGNMENT_NOT_READY',
    });
  });

  it('surfaces a second 401 as a WorkerHttpError instead of looping', async () => {
    const { fetch: fetchImpl, calls } = fakeFetch((call) => {
      if (call.url.endsWith('/register')) {
        return jsonResponse(
          {
            workerId: 'worker-1',
            sessionToken: 'session-1',
            refreshToken: 'refresh-1',
          },
          201,
        );
      }
      if (call.url.endsWith('/session/refresh')) {
        return jsonResponse({
          sessionToken: 'session-2',
          refreshToken: 'refresh-2',
        });
      }
      return jsonResponse({ error: { code: 'UNAUTHORIZED' } }, 401);
    });

    const client = await registeredClient(fetchImpl);
    await client.register();

    await expect(client.pollAssignments()).rejects.toBeInstanceOf(
      WorkerHttpError,
    );
    expect(
      calls.filter((call) => call.url.endsWith('/assignments')),
    ).toHaveLength(2);
    expect(
      calls.filter((call) => call.url.endsWith('/session/refresh')),
    ).toHaveLength(1);
  });
});

describe('backend', () => {
  it('CannedBackend emits exactly the MOCK_TOKENS words', async () => {
    const tokens: TokenChunk[] = [];
    const controller = new AbortController();
    await new CannedBackend().generate(
      'unused prompt',
      { maxTokens: 64, signal: controller.signal },
      (chunk) => tokens.push(chunk),
    );
    expect(tokens).toEqual([
      { token: 'Hello', index: 0 },
      { token: 'from', index: 1 },
      { token: 'the', index: 2 },
      { token: 'mock', index: 3 },
      { token: 'executor', index: 4 },
    ]);
  });

  it('CannedBackend stops at maxTokens', async () => {
    const tokens: TokenChunk[] = [];
    const controller = new AbortController();
    await new CannedBackend().generate(
      'unused prompt',
      { maxTokens: 2, signal: controller.signal },
      (chunk) => tokens.push(chunk),
    );
    expect(tokens).toEqual([
      { token: 'Hello', index: 0 },
      { token: 'from', index: 1 },
    ]);
  });

  it('SubprocessBackend reads NDJSON tokens from the echo backend', async () => {
    const script = fileURLToPath(
      new URL('../scripts/echo-backend.mjs', import.meta.url),
    );
    const backend = new SubprocessBackend(
      `"${process.execPath}" "${script}"`,
    );
    const tokens: TokenChunk[] = [];
    const controller = new AbortController();

    await backend.generate(
      'alpha beta gamma',
      { maxTokens: 10, signal: controller.signal },
      (chunk) => tokens.push(chunk),
    );

    expect(tokens).toEqual([
      { token: 'alpha', index: 0 },
      { token: 'beta', index: 1 },
      { token: 'gamma', index: 2 },
    ]);
  });
});

describe('loadConfig', () => {
  it('defaults the control plane URL and backend, and requires ENROLL_TOKEN', async () => {
    const config = loadConfig({
      ENROLL_TOKEN: 'seed-enroll-local',
      DEVICE_KEY_PATH: path.join(await tempDir(), 'key.json'),
    });

    expect(config.controlPlaneUrl).toBe('http://localhost:3000');
    expect(config.backend).toBe('canned');
    expect(config.deviceKeyPath).toContain('key.json');
    expect(config.enrollToken).toBe('seed-enroll-local');
    expect(config.backendCmd).toBeUndefined();
    expect(() => loadConfig({})).toThrow(/ENROLL_TOKEN/);
  });

  it('validates the subprocess backend configuration', () => {
    expect(() =>
      loadConfig({ ENROLL_TOKEN: 'seed-enroll-local', BACKEND: 'subprocess' }),
    ).toThrow(/BACKEND_CMD/);

    const config = loadConfig({
      ENROLL_TOKEN: 'seed-enroll-local',
      BACKEND: 'subprocess',
      BACKEND_CMD: 'node scripts/echo-backend.mjs',
    });
    expect(config.backend).toBe('subprocess');
    expect(config.backendCmd).toBe('node scripts/echo-backend.mjs');
  });
});
