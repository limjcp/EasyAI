import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CannedBackend,
  LLAMACPP_START_WAIT_MS,
  SubprocessBackend,
  type InferenceBackend,
  type TokenChunk,
} from '../src/backend.js';
import {
  WorkerClient,
  WorkerHttpError,
  type AcceptResult,
  type AcceptedFrontAssignment,
  type AcceptedRpcAssignment,
  type AssignmentSummary,
  type CapabilitiesReport,
  type HardwareSample,
} from '../src/client.js';
import { loadConfig, type WorkerConfig } from '../src/config.js';
import { type WalletSnapshot } from '../src/status.js';
import {
  runWorker,
  sampleCapabilities,
  type FrontPipelineBackend,
  type RpcPipelineHost,
  type WorkerLogger,
  type WorkerLoopClient,
} from '../src/index.js';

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
    role: 'single',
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
  readonly capabilitiesReports: CapabilitiesReport[] = [];

  polls: AssignmentSummary[] = [];
  pollResults: AssignmentSummary[][] = [];
  acceptResult: AcceptResult = acceptedResult;
  /** Rejects this many resolved-GPU capability posts (HTTP 500 semantics). */
  capabilitiesFailures = 0;
  /** Resolved-GPU posts wait on this before recording success, when set. */
  capabilitiesGate: Promise<void> | null = null;
  onComplete: (() => void) | null = null;
  onReject: (() => void) | null = null;
  onCall: ((name: string) => void) | null = null;
  onPollResult: ((result: AssignmentSummary[]) => void) | null = null;

  private posting = false;
  overlapDetected = false;

  async register(): Promise<{ workerId: string }> {
    this.calls.push('register');
    this.onCall?.('register');
    return { workerId: 'worker-1' };
  }

  async reportCapabilities(report: CapabilitiesReport): Promise<unknown> {
    this.calls.push('capabilities');
    this.capabilitiesReports.push(report);
    this.onCall?.('capabilities');
    if (report.gpuJson?.telemetry === 'available') {
      if (this.capabilitiesFailures > 0) {
        this.capabilitiesFailures -= 1;
        throw new Error('capabilities rejected (500)');
      }
      if (this.capabilitiesGate !== null) {
        await this.capabilitiesGate;
      }
    }
    return {};
  }

  async heartbeat(_sample: HardwareSample): Promise<unknown> {
    this.calls.push('heartbeat');
    this.onCall?.('heartbeat');
    return {};
  }

  async pollAssignments(): Promise<AssignmentSummary[]> {
    this.calls.push('poll');
    this.onCall?.('poll');
    const result =
      this.pollResults.length > 0
        ? this.pollResults.shift()!
        : this.polls.shift()
          ? [assignment]
          : [];
    this.onPollResult?.(result);
    return result;
  }

  async accept(_assignmentId: string): Promise<AcceptResult> {
    this.calls.push('accept');
    this.onCall?.('accept');
    return this.acceptResult;
  }

  async reject(_assignmentId: string, reason: string): Promise<unknown> {
    this.calls.push('reject');
    this.onCall?.('reject');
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
      this.onCall?.('tokens');
      this.batches.push([...chunks]);
      this.posted.push(...chunks);
      return { accepted: chunks.length };
    } finally {
      this.posting = false;
    }
  }

  async complete(_assignmentId: string): Promise<unknown> {
    this.calls.push('complete');
    this.onCall?.('complete');
    this.onComplete?.();
    return { ok: true };
  }

  /** Wallet sync is informational; not part of the protocol call sequence. */
  async getWallet(_limit = 20): Promise<WalletSnapshot> {
    return {
      currency: 'credits',
      spendable: false,
      beta: true,
      balanceUnits: 0,
      todayEarnedUnits: 0,
      lifetimeEarnedUnits: 0,
      recent: [],
    };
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

  it('polls while the hardware probe is still pending', async () => {
    const client = new StubClient();
    const controller = new AbortController();
    const poll = vi.spyOn(client, 'pollAssignments');
    let resolveProbe: (stdout: string) => void = () => {};
    const probe = new Promise<string>((resolve) => {
      resolveProbe = resolve;
    });
    let probeSettled = false;
    probe.then(
      () => {
        probeSettled = true;
      },
      () => {
        probeSettled = true;
      },
    );
    let polledWhilePending = false;
    client.onCall = (name) => {
      if (name !== 'poll') {
        return;
      }
      // The probe is still unresolved at the moment of the first poll.
      polledWhilePending = !probeSettled;
      controller.abort();
      // Release the deferred probe so its timeout timer is cleared.
      resolveProbe('');
    };

    await runWorker(await testConfig(), new CannedBackend(), client, {
      signal: controller.signal,
      pollIntervalMs: 5,
      logger: silentLogger,
      profileDeps: {
        // Long enough that it can only fire if startup awaited the probe;
        // the resolved-first-poll assertion below would fail in that case.
        nvidiaSmiTimeoutMs: 10_000,
        execSmi: () => probe,
      },
    });

    expect(poll).toHaveBeenCalled();
    expect(polledWhilePending).toBe(true);
  });

  it('re-reports capabilities exactly once when the GPU probe first resolves', async () => {
    const client = new StubClient();
    const controller = new AbortController();
    let probes = 0;
    let heartbeats = 0;
    client.onCall = (name) => {
      if (name !== 'heartbeat') {
        return;
      }
      heartbeats += 1;
      if (heartbeats >= 6) {
        controller.abort();
      }
    };

    await runWorker(
      await testConfig({ vramMb: 12_000 }),
      new CannedBackend(),
      client,
      {
        signal: controller.signal,
        pollIntervalMs: 5,
        heartbeatIntervalMs: 5,
        hardwareRefreshMs: 5,
        logger: silentLogger,
        profileDeps: {
          execSmi: () => {
            probes += 1;
            return Promise.resolve(
              'NVIDIA GeForce RTX 4090, 555.00, 24576, 20000',
            );
          },
        },
      },
    );

    // Several refreshes ran, but capabilities were posted exactly twice: the
    // initial degraded report plus one resolved-GPU re-report.
    expect(probes).toBeGreaterThanOrEqual(2);
    expect(heartbeats).toBeGreaterThanOrEqual(2);
    expect(client.capabilitiesReports).toHaveLength(2);
    expect(client.capabilitiesReports[0]?.gpuJson).toMatchObject({
      telemetry: 'unavailable',
      vramAvailableMb: 12_000,
    });
    expect(client.capabilitiesReports[1]?.gpuJson).toMatchObject({
      telemetry: 'available',
      vramAvailableMb: 20_000,
    });
  });

  it('re-posts capabilities at most once across repeated recoveries', async () => {
    const client = new StubClient();
    const controller = new AbortController();
    const gpuRow = 'NVIDIA GeForce RTX 4090, 555.00, 24576, 20000';
    // Degraded → recovered → degraded → recovered again → degraded.
    const results = ['', gpuRow, '', gpuRow, ''];
    let probes = 0;
    let heartbeats = 0;
    client.onCall = (name) => {
      if (name !== 'heartbeat') {
        return;
      }
      heartbeats += 1;
      if (heartbeats >= 12) {
        controller.abort();
      }
    };

    await runWorker(await testConfig(), new CannedBackend(), client, {
      signal: controller.signal,
      pollIntervalMs: 5,
      heartbeatIntervalMs: 5,
      hardwareRefreshMs: 1,
      logger: silentLogger,
      profileDeps: {
        execSmi: () => {
          const result = results[probes] ?? '';
          probes += 1;
          return Promise.resolve(result);
        },
      },
    });

    // Both unknown→available transitions happened...
    expect(probes).toBeGreaterThanOrEqual(5);
    // ...but the second recovery must not re-post: exactly two POSTs total
    // (initial degraded report + the first resolved-GPU re-report).
    expect(client.capabilitiesReports).toHaveLength(2);
    expect(client.capabilitiesReports[1]?.gpuJson).toMatchObject({
      telemetry: 'available',
      vramAvailableMb: 20_000,
    });
  });

  it('does not re-post capabilities after the run aborts', async () => {
    const client = new StubClient();
    const controller = new AbortController();
    const poll = vi.spyOn(client, 'pollAssignments');
    let resolveProbe: (stdout: string) => void = () => {};
    const probe = new Promise<string>((resolve) => {
      resolveProbe = resolve;
    });
    client.onCall = (name) => {
      if (name === 'poll') {
        controller.abort();
      }
    };

    await runWorker(await testConfig(), new CannedBackend(), client, {
      signal: controller.signal,
      pollIntervalMs: 5,
      logger: silentLogger,
      profileDeps: {
        nvidiaSmiTimeoutMs: 10_000,
        execSmi: () => probe,
      },
    });

    // The run aborted before any probe result existed: one degraded report.
    expect(poll).toHaveBeenCalled();
    expect(client.capabilitiesReports).toHaveLength(1);

    // Resolve the probe after shutdown: the abort guard must suppress the
    // otherwise-eligible re-post.
    resolveProbe('NVIDIA GeForce RTX 4090, 555.00, 24576, 20000');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(client.capabilitiesReports).toHaveLength(1);
  });

  it('retries the resolved-GPU capabilities post until the server confirms it', async () => {
    const client = new StubClient();
    const controller = new AbortController();
    // The first resolved-GPU POST fails the way a 5xx would.
    client.capabilitiesFailures = 1;
    let heartbeats = 0;
    client.onCall = (name) => {
      if (name !== 'heartbeat') {
        return;
      }
      heartbeats += 1;
      if (heartbeats >= 8) {
        controller.abort();
      }
    };

    await runWorker(
      await testConfig({ vramMb: 12_000 }),
      new CannedBackend(),
      client,
      {
        signal: controller.signal,
        pollIntervalMs: 5,
        heartbeatIntervalMs: 5,
        hardwareRefreshMs: 5,
        logger: silentLogger,
        profileDeps: {
          execSmi: () =>
            Promise.resolve('NVIDIA GeForce RTX 4090, 555.00, 24576, 20000'),
        },
      },
    );

    const resolved = client.capabilitiesReports.filter(
      (report) => report.gpuJson?.telemetry === 'available',
    );
    // Initial degraded report, one failed resolved-GPU post, one retry.
    expect(client.capabilitiesReports[0]?.gpuJson).toMatchObject({
      telemetry: 'unavailable',
      vramAvailableMb: 12_000,
    });
    expect(resolved).toHaveLength(2);
    expect(resolved[1]?.gpuJson).toMatchObject({
      telemetry: 'available',
      vramAvailableMb: 20_000,
    });
    // The retry succeeded, so the flag is confirmed: later heartbeats sent no
    // third report even though the run kept ticking before the abort.
    expect(client.capabilitiesReports).toHaveLength(3);
  });

  it('starts no further capabilities post after abort during the retry', async () => {
    const client = new StubClient();
    const controller = new AbortController();
    // First resolved-GPU post fails; the retry hangs until after shutdown.
    client.capabilitiesFailures = 1;
    let releaseRetry: () => void = () => {};
    client.capabilitiesGate = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });
    let heartbeats = 0;
    let reportsAtAbort = -1;
    client.onCall = (name) => {
      if (name !== 'heartbeat') {
        return;
      }
      heartbeats += 1;
      if (heartbeats >= 6) {
        reportsAtAbort = client.capabilitiesReports.length;
        controller.abort();
      }
    };

    await runWorker(await testConfig(), new CannedBackend(), client, {
      signal: controller.signal,
      pollIntervalMs: 5,
      heartbeatIntervalMs: 5,
      hardwareRefreshMs: 5,
      logger: silentLogger,
      profileDeps: {
        execSmi: () =>
          Promise.resolve('NVIDIA GeForce RTX 4090, 555.00, 24576, 20000'),
      },
    });

    // Degraded report, failed resolved-GPU post, in-flight retry.
    expect(reportsAtAbort).toBe(3);
    expect(
      client.capabilitiesReports.filter(
        (report) => report.gpuJson?.telemetry === 'available',
      ),
    ).toHaveLength(2);

    // The retry resolves after shutdown; no further POST may be started.
    releaseRetry();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(client.capabilitiesReports).toHaveLength(reportsAtAbort);
  });

  it('warns once per degraded transition, not once per heartbeat', async () => {
    const client = new StubClient();
    const controller = new AbortController();
    const warnings: string[] = [];
    const logger: WorkerLogger = {
      info: () => {},
      warn: (message) => warnings.push(message),
      error: () => {},
    };
    const gpuRow = 'NVIDIA GeForce RTX 4090, 555.00, 24576, 20000';
    // Degraded ×3, recovered, degraded again, then repeated degraded.
    const results = ['', '', '', gpuRow, '', ''];
    let probes = 0;
    let heartbeats = 0;
    client.onCall = (name) => {
      if (name !== 'heartbeat') {
        return;
      }
      heartbeats += 1;
      if (heartbeats >= 10) {
        controller.abort();
      }
    };

    await runWorker(await testConfig(), new CannedBackend(), client, {
      signal: controller.signal,
      pollIntervalMs: 5,
      heartbeatIntervalMs: 5,
      hardwareRefreshMs: 1,
      logger,
      profileDeps: {
        execSmi: () => {
          const result = results[probes] ?? '';
          probes += 1;
          return Promise.resolve(result);
        },
      },
    });

    expect(probes).toBeGreaterThanOrEqual(6);
    expect(heartbeats).toBeGreaterThanOrEqual(6);
    // Three degraded refreshes warn once; recovery is silent; the second
    // degradation warns once more; later degraded refreshes stay silent.
    expect(
      warnings.filter((message) =>
        message.includes('GPU telemetry unavailable'),
      ),
    ).toHaveLength(2);
  });

  it('refreshes the cached hardware sample at most once per interval', async () => {
    const client = new StubClient();
    const controller = new AbortController();
    let probes = 0;
    let heartbeats = 0;
    client.onCall = (name) => {
      if (name !== 'heartbeat') {
        return;
      }
      heartbeats += 1;
      if (heartbeats >= 2) {
        controller.abort();
      }
    };

    await runWorker(await testConfig(), new CannedBackend(), client, {
      signal: controller.signal,
      pollIntervalMs: 5,
      heartbeatIntervalMs: 5,
      hardwareRefreshMs: 60_000,
      logger: silentLogger,
      profileDeps: {
        execSmi: () => {
          probes += 1;
          return Promise.resolve('');
        },
      },
    });

    // Two heartbeats inside the 60 s window share one probe result.
    expect(heartbeats).toBeGreaterThanOrEqual(2);
    expect(probes).toBe(1);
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

const GGUF_SHA = 'a'.repeat(64);

const rpcAcceptResult: AcceptedRpcAssignment = {
  outcome: 'ACCEPTED',
  assignmentId: ASSIGNMENT_ID,
  jobId: JOB_ID,
  pipeline: {
    role: 'rpc',
    shardKey: 'astral-27b/shard-1',
    firstLayer: 0,
    lastLayer: 5,
    llamacppBuild: 'b11960',
  },
};

const frontAcceptResult: AcceptedFrontAssignment = {
  outcome: 'ACCEPTED',
  assignmentId: ASSIGNMENT_ID,
  jobId: JOB_ID,
  prompt: 'ignored prompt text',
  maxTokens: 64,
  pipeline: {
    role: 'front',
    rpcPeers: [
      { assignmentId: 'rpc-row-1', address: '10.0.0.11:50052' },
      { assignmentId: 'rpc-row-2', address: '10.0.0.12:50052' },
    ],
    ggufSha256: GGUF_SHA,
    ggufSizeBytes: 2_000_000_000,
    llamacppBuild: 'b11960',
  },
};

class StubRpcHost implements RpcPipelineHost {
  constructor(
    private readonly events: string[],
    private readonly onStart: () => void,
    private readonly onStop: () => void,
  ) {}

  async start(): Promise<void> {
    this.onStart();
    this.events.push('rpc.start');
  }

  async stop(): Promise<void> {
    this.events.push('rpc.stop');
    this.onStop();
  }
}

class StubFrontBackend implements FrontPipelineBackend {
  constructor(
    private readonly events: string[],
    private readonly failStart = false,
  ) {}

  async start(): Promise<void> {
    if (this.failStart) {
      throw new Error('GGUF SHA-256 mismatch');
    }
    this.events.push('front.start');
  }

  async generate(
    _prompt: string,
    _opts: { maxTokens: number; signal: AbortSignal },
    onToken: (chunk: TokenChunk) => void,
  ): Promise<void> {
    this.events.push('front.generate');
    onToken({ token: 'Hello', index: 0 });
    onToken({ token: 'from', index: 1 });
  }

  async stop(): Promise<void> {
    this.events.push('front.stop');
  }
}

describe('runWorker pipeline roles', () => {
  it('hosts an rpc assignment until it leaves the claimable list without posting tokens or completing', async () => {
    const client = new StubClient();
    const controller = new AbortController();
    const events: string[] = [];
    let hosting = false;
    let created = 0;

    // 1: main loop sees the row; 2-3: it is still claimable while hosting;
    // 4: the server marked it terminal (COMPLETED/RELEASED).
    client.pollResults = [[assignment], [assignment], [assignment], []];
    client.acceptResult = rpcAcceptResult;
    client.onCall = (name) => {
      if (name === 'accept' || name === 'capabilities') {
        events.push(`client.${name}`);
      }
    };
    client.onPollResult = (result) => {
      if (hosting) {
        events.push(`poll:${result.length}`);
      }
    };

    await runWorker(
      await testConfig({ role: 'rpc', rpcAdvertiseAddr: '10.0.0.11:50052' }),
      new CannedBackend(),
      client,
      {
        signal: controller.signal,
        pollIntervalMs: 5,
        logger: silentLogger,
        createRpcHost: () => {
          created += 1;
          return new StubRpcHost(
            events,
            () => {
              hosting = true;
            },
            () => {
              hosting = false;
              controller.abort();
            },
          );
        },
      },
    );

    // Fix A: the host is created once at role startup, before capabilities are
    // advertised and before the first accept; ACCEPTED ⟹ listening holds.
    expect(created).toBe(1);
    expect(events.indexOf('rpc.start')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('rpc.start')).toBeLessThan(
      events.indexOf('client.capabilities'),
    );
    expect(events.indexOf('rpc.start')).toBeLessThan(
      events.indexOf('client.accept'),
    );
    expect(events).toEqual([
      'rpc.start',
      'client.capabilities',
      'poll:1',
      'client.accept',
      'poll:1',
      'poll:1',
      'poll:0',
      'rpc.stop',
    ]);
    expect(client.calls).toEqual([
      'register',
      'capabilities',
      'heartbeat',
      'poll',
      'accept',
      'poll',
      'poll',
      'poll',
    ]);
    // The server owns RPC-row completion; the worker must never touch these.
    expect(client.calls).not.toContain('tokens');
    expect(client.calls).not.toContain('complete');
    expect(client.calls).not.toContain('reject');
    expect(client.capabilitiesReports[0]?.backendCapabilities).toMatchObject({
      role: 'rpc',
      backend: 'rpc',
      rpcListenAddr: '10.0.0.11:50052',
    });
  });

  it('tears down the rpc backend promptly when a cancelled job leaves the list', async () => {
    const client = new StubClient();
    const controller = new AbortController();
    const pollIntervalMs = 10;
    let hosting = false;
    let goneAt: number | null = null;
    let stoppedAt: number | null = null;
    let hostStops = 0;

    client.pollResults = [[assignment], [assignment], []];
    client.acceptResult = rpcAcceptResult;
    client.onPollResult = (result) => {
      if (hosting && result.length === 0) {
        goneAt = Date.now();
      }
    };

    await runWorker(
      await testConfig({ role: 'rpc', rpcAdvertiseAddr: '10.0.0.11:50052' }),
      new CannedBackend(),
      client,
      {
        signal: controller.signal,
        pollIntervalMs,
        logger: silentLogger,
        createRpcHost: () => ({
          async start() {
            hosting = true;
          },
          async stop() {
            hostStops += 1;
            stoppedAt = Date.now();
            hosting = false;
            controller.abort();
          },
        }),
      },
    );

    expect(goneAt).not.toBeNull();
    expect(stoppedAt).not.toBeNull();
    // Same poll → same tick teardown: no wait for the next interval.
    expect(stoppedAt! - goneAt!).toBeLessThanOrEqual(50);
    expect(hostStops).toBe(1);
    expect(client.calls).not.toContain('complete');
    expect(client.calls).not.toContain('tokens');
  });

  it('rejects without accepting when the rpc backend cannot restart after a teardown', async () => {
    const client = new StubClient();
    const controller = new AbortController();
    let starts = 0;
    let hosting = false;

    // 1: first job; 2-3: hosted; 4: the row leaves and tears the host down;
    // 5: a new row arrives; 6: idle after the reject aborts the loop.
    client.pollResults = [
      [assignment],
      [assignment],
      [assignment],
      [],
      [assignment],
      [],
    ];
    client.acceptResult = rpcAcceptResult;
    client.onReject = () => controller.abort();

    await runWorker(
      await testConfig({ role: 'rpc', rpcAdvertiseAddr: '10.0.0.11:50052' }),
      new CannedBackend(),
      client,
      {
        signal: controller.signal,
        pollIntervalMs: 5,
        logger: silentLogger,
        createRpcHost: () => ({
          async start() {
            starts += 1;
            if (starts > 1) {
              throw new Error('rpc port unavailable');
            }
            hosting = true;
          },
          async stop() {
            hosting = false;
          },
        }),
      },
    );

    // Fix A: the second row is rejected while still READY — never accepted
    // against a backend that is not listening.
    expect(starts).toBe(2);
    expect(hosting).toBe(false);
    expect(client.calls.filter((call) => call === 'accept')).toHaveLength(1);
    expect(client.rejectReasons).toEqual(['rpc backend failed to start']);
    expect(client.calls).not.toContain('tokens');
    expect(client.calls).not.toContain('complete');
  });

  it('runs the front flow: verify+spawn, generate, post tokens, complete, then stop', async () => {
    const client = new StubClient();
    const controller = new AbortController();
    const events: string[] = [];
    let received: AcceptedFrontAssignment | null = null;
    const backend = new StubFrontBackend(events);

    client.polls = [assignment];
    client.acceptResult = frontAcceptResult;
    client.onCall = (name) => {
      if (name === 'tokens' || name === 'complete') {
        events.push(`client.${name}`);
      }
    };
    client.onComplete = () => controller.abort();

    await runWorker(
      await testConfig({ role: 'front', backend: 'llamacpp' }),
      new CannedBackend(),
      client,
      {
        signal: controller.signal,
        pollIntervalMs: 5,
        logger: silentLogger,
        createFrontBackend: (accepted) => {
          received = accepted;
          return backend;
        },
      },
    );

    // The accept block is the authority for weights and peers.
    expect(received).toBe(frontAcceptResult);
    expect(received!.pipeline.ggufSha256).toBe(GGUF_SHA);
    expect(received!.pipeline.rpcPeers.map((peer) => peer.address)).toEqual([
      '10.0.0.11:50052',
      '10.0.0.12:50052',
    ]);
    expect(events).toEqual([
      'front.start',
      'front.generate',
      'client.tokens',
      'client.complete',
      'front.stop',
    ]);
    expect(client.calls).toEqual([
      'register',
      'capabilities',
      'heartbeat',
      'poll',
      'accept',
      'tokens',
      'complete',
    ]);
    expect(client.posted).toEqual([
      { token: 'Hello', index: 0 },
      { token: 'from', index: 1 },
    ]);
  });

  it('rejects a front assignment whose backend fails to start (fail closed, no tokens)', async () => {
    const client = new StubClient();
    const controller = new AbortController();
    const events: string[] = [];
    const backend = new StubFrontBackend(events, true);

    client.polls = [assignment];
    client.acceptResult = frontAcceptResult;
    client.onReject = () => controller.abort();

    await runWorker(
      await testConfig({ role: 'front', backend: 'llamacpp' }),
      new CannedBackend(),
      client,
      {
        signal: controller.signal,
        pollIntervalMs: 5,
        logger: silentLogger,
        createFrontBackend: () => backend,
      },
    );

    expect(events).toEqual([]);
    expect(client.calls).toEqual([
      'register',
      'capabilities',
      'heartbeat',
      'poll',
      'accept',
      'reject',
    ]);
    expect(client.rejectReasons[0]).toContain('front backend');
    expect(client.calls).not.toContain('tokens');
    expect(client.calls).not.toContain('complete');
  });

  it('establishes the session through bootstrapSession instead of register (R-1)', async () => {
    const client = new StubClient();
    const controller = new AbortController();
    client.register = async () => {
      throw new Error('register must not be called on a token-less restart');
    };
    client.onCall = (name) => {
      if (name === 'poll') {
        controller.abort();
      }
    };

    await runWorker(await testConfig(), new CannedBackend(), client, {
      signal: controller.signal,
      pollIntervalMs: 5,
      logger: silentLogger,
      bootstrapSession: async () => ({}),
    });

    expect(client.calls).not.toContain('register');
    expect(client.calls.slice(0, 3)).toEqual(['capabilities', 'heartbeat', 'poll']);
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

  it('parses a front pipeline accept block into the rpc peers and GGUF identity', async () => {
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
      return jsonResponse({
        assignmentId: ASSIGNMENT_ID,
        jobId: JOB_ID,
        prompt: 'ignored prompt text',
        maxTokens: 128,
        pipeline: {
          role: 'front',
          rpcPeers: [
            { assignmentId: 'rpc-row-1', address: '10.0.0.11:50052' },
            { assignmentId: 'rpc-row-2', address: '10.0.0.12:50052' },
          ],
          ggufSha256: GGUF_SHA,
          ggufSizeBytes: 2_000_000_000,
          llamacppBuild: 'b11960',
        },
      });
    });

    const client = await registeredClient(fetchImpl);
    await client.register();

    await expect(client.accept(ASSIGNMENT_ID)).resolves.toEqual({
      outcome: 'ACCEPTED',
      assignmentId: ASSIGNMENT_ID,
      jobId: JOB_ID,
      prompt: 'ignored prompt text',
      maxTokens: 128,
      pipeline: {
        role: 'front',
        rpcPeers: [
          { assignmentId: 'rpc-row-1', address: '10.0.0.11:50052' },
          { assignmentId: 'rpc-row-2', address: '10.0.0.12:50052' },
        ],
        ggufSha256: GGUF_SHA,
        ggufSizeBytes: 2_000_000_000,
        llamacppBuild: 'b11960',
      },
    });
  });

  it('parses an rpc pipeline accept block without demanding a prompt', async () => {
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
      return jsonResponse({
        assignmentId: ASSIGNMENT_ID,
        jobId: JOB_ID,
        pipeline: {
          role: 'rpc',
          shardKey: 'astral-27b/shard-1',
          firstLayer: 0,
          lastLayer: 5,
          llamacppBuild: 'b11960',
        },
      });
    });

    const client = await registeredClient(fetchImpl);
    await client.register();

    const result = await client.accept(ASSIGNMENT_ID);
    expect(result).toEqual({
      outcome: 'ACCEPTED',
      assignmentId: ASSIGNMENT_ID,
      jobId: JOB_ID,
      pipeline: {
        role: 'rpc',
        shardKey: 'astral-27b/shard-1',
        firstLayer: 0,
        lastLayer: 5,
        llamacppBuild: 'b11960',
      },
    });
    expect(result).not.toHaveProperty('prompt');
  });

  it('advertises role, build and rpc listen address in backendCapabilities', async () => {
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
      return jsonResponse({ hardwareProfileId: 'hardware-1' });
    });
    const config = await testConfig({
      role: 'rpc',
      llamacppBuild: 'b11960',
      rpcAdvertiseAddr: '10.0.0.11:50052',
    });
    const client = new WorkerClient(config, { fetch: fetchImpl });
    await client.register();

    await client.reportCapabilities({
      backendCapabilities: { models: ['astral-27b'] },
    });

    const report = calls.at(-1)!.body as {
      backendCapabilities: Record<string, unknown>;
    };
    expect(report.backendCapabilities).toMatchObject({
      models: ['astral-27b'],
      role: 'rpc',
      backend: 'rpc',
      llamacppBuild: 'b11960',
      rpcListenAddr: '10.0.0.11:50052',
    });
  });
});

describe('sampleCapabilities', () => {
  it('reports the pipeline role and front build', async () => {
    const report = await sampleCapabilities(
      await testConfig({
        role: 'front',
        backend: 'llamacpp',
        llamacppBuild: 'b11960',
        modelKeys: ['astral-27b'],
        vramMb: 16_384,
      }),
    );
    expect(report.backendCapabilities).toMatchObject({
      models: ['astral-27b'],
      role: 'front',
      backend: 'llamacpp',
      llamacppBuild: 'b11960',
    });
  });
});

describe('backend', () => {
  it('pins the llama-server readiness wait at 120 s (carried fix C)', () => {
    // Model load on a volunteer box is unbounded operator time; 120 s is the
    // documented upper bound in the README's pipeline section. A shorter
    // default would reject healthy-but-slow hosts.
    expect(LLAMACPP_START_WAIT_MS).toBe(120_000);
  });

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
  it('defaults the control plane URL and backend, and accepts a token-less restart', async () => {
    const config = loadConfig({
      ENROLL_TOKEN: 'seed-enroll-local',
      DEVICE_KEY_PATH: path.join(await tempDir(), 'key.json'),
    });

    expect(config.controlPlaneUrl).toBe('http://localhost:3000');
    expect(config.backend).toBe('canned');
    expect(config.deviceKeyPath).toContain('key.json');
    expect(config.enrollToken).toBe('seed-enroll-local');
    expect(config.backendCmd).toBeUndefined();

    // R-1: the enroll token is optional at this layer; `establishSession`
    // decides between enroll and the saved refresh token.
    expect(loadConfig({}).enrollToken).toBeUndefined();
    expect(loadConfig({ ENROLL_TOKEN: '   ' }).enrollToken).toBeUndefined();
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
