import { describe, expect, it, vi } from 'vitest';
import {
  type InferenceBackend,
  type TokenChunk,
} from '../src/backend.js';
import {
  type AcceptResult,
  type AcceptedAssignment,
  type AssignmentSummary,
  type CapabilitiesReport,
  type HardwareSample,
  WorkerClient,
} from '../src/client.js';
import { type WorkerConfig } from '../src/config.js';
import {
  runWorker,
  type WorkerLogger,
  type WorkerLoopClient,
} from '../src/index.js';
import {
  isAssignmentWithinPolicy,
  startStatusServer,
  type SidecarStatus,
} from '../src/status.js';

/**
 * Sidecar status endpoint + local policy pre-check tests (native worker app,
 * Task 3).
 *
 * The status server is a loopback-only, bearer-protected read of the sidecar's
 * latest report: no token means no data. The policy pre-check is the local
 * veto over server assignments (spec §5.4: the server never overrides local
 * limits). The loop tests pin what the sidecar controls on a pause/shutdown:
 * the in-flight token batch drains, no new assignment is polled, and the
 * process stops. Full pause = kill semantics live in Task 4's core.
 */

const ASSIGNMENT_ID = '11111111-1111-4111-8111-111111111111';
const JOB_ID = '22222222-2222-4222-8222-222222222222';

const silentLogger: WorkerLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

const assignment: AssignmentSummary = {
  assignmentId: ASSIGNMENT_ID,
  jobId: JOB_ID,
  stageIndex: 0,
  attempt: 1,
};

function testConfig(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    controlPlaneUrl: 'http://127.0.0.1:1',
    enrollToken: 'seed-enroll-test',
    deviceKeyPath: 'unused-device-key.json',
    backend: 'canned',
    role: 'single',
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * A real `WorkerClient` with a stub transport: `resumeSession` mints the
 * in-memory session token, then the poll returns the fixture entry untouched.
 */
async function pollSummary(
  entry: Record<string, unknown>,
): Promise<AssignmentSummary> {
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/v1/worker/session/refresh')) {
      return jsonResponse({
        sessionToken: 'session-1',
        refreshToken: 'refresh-1',
      });
    }
    if (url.endsWith('/v1/worker/assignments')) {
      return jsonResponse({ assignments: [entry] });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;
  const client = new WorkerClient(testConfig(), {
    fetch: fetchImpl,
    requestTimeoutMs: 1_000,
  });
  await client.resumeSession('refresh-1');
  const [summary] = await client.pollAssignments();
  return summary!;
}

/** Structural stand-in for `WorkerClient`; records the exact call sequence. */
class StubLoopClient implements WorkerLoopClient {
  readonly calls: string[] = [];
  readonly rejectReasons: string[] = [];
  readonly postedBatches: TokenChunk[][] = [];

  pollResults: AssignmentSummary[][] = [];
  pollCount = 0;
  acceptResult: AcceptedAssignment = {
    outcome: 'ACCEPTED',
    assignmentId: ASSIGNMENT_ID,
    jobId: JOB_ID,
    prompt: 'ignored prompt text',
    maxTokens: 256,
  };

  onPostTokens: (() => void) | null = null;
  onReject: (() => void) | null = null;
  onComplete: (() => void) | null = null;

  async register(): Promise<{ workerId: string }> {
    this.calls.push('register');
    return { workerId: 'worker-1' };
  }

  async reportCapabilities(_report: CapabilitiesReport): Promise<unknown> {
    this.calls.push('capabilities');
    return {};
  }

  async heartbeat(_sample: HardwareSample): Promise<unknown> {
    return {};
  }

  async pollAssignments(): Promise<AssignmentSummary[]> {
    this.calls.push('poll');
    this.pollCount += 1;
    return this.pollResults.shift() ?? [];
  }

  async accept(assignmentId: string): Promise<AcceptResult> {
    this.calls.push('accept');
    return { ...this.acceptResult, assignmentId };
  }

  async reject(_assignmentId: string, reason: string): Promise<unknown> {
    this.calls.push('reject');
    this.rejectReasons.push(reason);
    this.onReject?.();
    return {};
  }

  async postTokens(_assignmentId: string, chunks: TokenChunk[]): Promise<unknown> {
    this.calls.push('tokens');
    this.postedBatches.push(chunks);
    this.onPostTokens?.();
    return {};
  }

  async complete(_assignmentId: string): Promise<unknown> {
    this.calls.push('complete');
    this.onComplete?.();
    return {};
  }
}

function cannedTokens(count: number): InferenceBackend {
  return {
    async generate(_prompt, _options, onToken) {
      for (let index = 0; index < count; index += 1) {
        onToken({ token: 't', index });
      }
    },
  };
}

function neverRunBackend(): InferenceBackend {
  return {
    async generate() {
      throw new Error('backend must not run');
    },
  };
}

describe('startStatusServer', () => {
  it('requires the launch token and serves the latest report', async () => {
    const srv = await startStatusServer('tok');
    const url = `http://127.0.0.1:${srv.port}/status`;
    try {
      const noToken = await fetch(url);
      expect(noToken.status).toBe(401);
      expect(await noToken.json()).toEqual({
        error: { code: 'UNAUTHORIZED' },
      });

      const wrongToken = await fetch(url, {
        headers: { authorization: 'Bearer nope' },
      });
      expect(wrongToken.status).toBe(401);

      const initial = await fetch(url, {
        headers: { authorization: 'Bearer tok' },
      });
      expect(initial.status).toBe(200);
      expect(await initial.json()).toEqual({
        state: 'IDLE',
        jobsCompleted: 0,
        tokensProduced: 0,
        uptimeMs: 0,
      });

      srv.report({
        state: 'EXECUTING',
        jobId: JOB_ID,
        model: 'astral-27b',
        jobsCompleted: 2,
        tokensProduced: 40,
        uptimeMs: 1,
      });
      const ok = await fetch(url, {
        headers: { authorization: 'Bearer tok' },
      });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({
        state: 'EXECUTING',
        jobId: JOB_ID,
        model: 'astral-27b',
        jobsCompleted: 2,
        tokensProduced: 40,
        uptimeMs: 1,
      });

      // A later report replaces the payload rather than accumulating.
      srv.report({
        state: 'IDLE',
        jobsCompleted: 3,
        tokensProduced: 41,
        uptimeMs: 2,
      });
      const replaced = await fetch(url, {
        headers: { authorization: 'Bearer tok' },
      });
      expect(await replaced.json()).toEqual({
        state: 'IDLE',
        jobsCompleted: 3,
        tokensProduced: 41,
        uptimeMs: 2,
      });
    } finally {
      await srv.close();
    }

    // The listener is gone; the process-lifetime payload died with it.
    await expect(fetch(url)).rejects.toThrow();
  });

  it('exposes only GET /status', async () => {
    const srv = await startStatusServer('tok');
    try {
      const base = `http://127.0.0.1:${srv.port}`;
      expect((await fetch(`${base}/nope`)).status).toBe(404);
      expect(
        (await fetch(`${base}/status`, { method: 'POST' })).status,
      ).toBe(405);
    } finally {
      await srv.close();
    }
  });
});

describe('POST /revoke', () => {
  const REVOKE_PATH = '/revoke';

  async function revokeServer(
    handler: {
      readonly hasSession: boolean;
      revokeSelf(): Promise<void>;
    },
  ): Promise<{ port: number; close(): Promise<void> }> {
    return startStatusServer('tok', { revoke: handler });
  }

  it('revokes through the sidecar when the launch token is valid', async () => {
    const revoked: string[] = [];
    const srv = await revokeServer({
      hasSession: true,
      async revokeSelf() {
        revoked.push('revoke-self');
      },
    });
    try {
      const response = await fetch(
        `http://127.0.0.1:${srv.port}${REVOKE_PATH}`,
        {
          method: 'POST',
          headers: { authorization: 'Bearer tok' },
        },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(revoked).toEqual(['revoke-self']);
    } finally {
      await srv.close();
    }
  });

  it('refuses a non-POST /revoke', async () => {
    const revokeSelf = vi.fn(async () => {});
    const srv = await revokeServer({ hasSession: true, revokeSelf });
    try {
      const response = await fetch(
        `http://127.0.0.1:${srv.port}${REVOKE_PATH}`,
        { headers: { authorization: 'Bearer tok' } },
      );
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('POST');
      expect(revokeSelf).not.toHaveBeenCalled();
    } finally {
      await srv.close();
    }
  });

  it('refuses a bad token with 401 and never calls the server', async () => {
    const revokeSelf = vi.fn(async () => {});
    const srv = await revokeServer({ hasSession: true, revokeSelf });
    try {
      const response = await fetch(
        `http://127.0.0.1:${srv.port}${REVOKE_PATH}`,
        {
          method: 'POST',
          headers: { authorization: 'Bearer nope' },
        },
      );
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({
        error: { code: 'UNAUTHORIZED' },
      });
      expect(revokeSelf).not.toHaveBeenCalled();
    } finally {
      await srv.close();
    }
  });

  it('answers 503 with no session and calls nothing server-side', async () => {
    const revokeSelf = vi.fn(async () => {});
    const srv = await revokeServer({ hasSession: false, revokeSelf });
    try {
      const response = await fetch(
        `http://127.0.0.1:${srv.port}${REVOKE_PATH}`,
        {
          method: 'POST',
          headers: { authorization: 'Bearer tok' },
        },
      );
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: { code: 'NO_SESSION' },
      });
      expect(revokeSelf).not.toHaveBeenCalled();
    } finally {
      await srv.close();
    }
  });
});

describe('WorkerClient.revokeSelf', () => {
  it('posts to revoke-self with the in-memory session token', async () => {
    const calls: Array<{
      url: string;
      method: string | undefined;
      authorization: string | undefined;
    }> = [];

    const fetchImpl = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (url.endsWith('/v1/worker/session/refresh')) {
        return jsonResponse({
          sessionToken: 'session-1',
          refreshToken: 'refresh-1',
        });
      }
      calls.push({
        url,
        method: init?.method,
        authorization: (init?.headers as Record<string, string> | undefined)
          ?.authorization,
      });
      return jsonResponse({
        workerId: 'worker-1',
        status: 'revoked',
        revokedAt: '2026-11-01T00:00:00.000Z',
      });
    }) as unknown as typeof fetch;

    const client = new WorkerClient(testConfig(), {
      fetch: fetchImpl,
      requestTimeoutMs: 1_000,
    });
    await client.resumeSession('refresh-1');
    await client.revokeSelf();

    expect(calls).toEqual([
      {
        url: 'http://127.0.0.1:1/v1/worker/revoke-self',
        method: 'POST',
        authorization: 'Bearer session-1',
      },
    ]);
  });

  it('refuses to call the server without a session', async () => {
    const fetchImpl = vi.fn();
    const client = new WorkerClient(testConfig(), {
      fetch: fetchImpl as unknown as typeof fetch,
    });

    await expect(client.revokeSelf()).rejects.toThrow(
      'worker is not registered',
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('pollAssignments policy fields', () => {
  it('carries model and estimatedVramMb from the poll entry', async () => {
    const summary = await pollSummary({
      assignmentId: ASSIGNMENT_ID,
      jobId: JOB_ID,
      stageIndex: 0,
      attempt: 1,
      model: 'm-test',
      estimatedVramMb: 1049,
    });
    expect(summary.model).toBe('m-test');
    expect(summary.estimatedVramMb).toBe(1049);
  });

  it('drops a mistyped model and estimatedVramMb instead of trusting them', async () => {
    const summary = await pollSummary({
      assignmentId: ASSIGNMENT_ID,
      jobId: JOB_ID,
      stageIndex: 0,
      attempt: 1,
      model: 42,
      estimatedVramMb: 'big',
    });
    expect(summary.model).toBeUndefined();
    expect(summary.estimatedVramMb).toBeUndefined();
  });
});

describe('isAssignmentWithinPolicy', () => {
  it('vetoes an over-budget assignment parsed from the poll view', async () => {
    const config = { modelKeys: ['m-allowed'], vramMb: 512 };
    const overBudget = await pollSummary({
      assignmentId: ASSIGNMENT_ID,
      jobId: JOB_ID,
      stageIndex: 0,
      attempt: 1,
      model: 'm-test',
      estimatedVramMb: 1049,
    });
    expect(isAssignmentWithinPolicy(config, overBudget)).toBe(false);

    // Mistyped fields are dropped by the parser, so the gate stays open and
    // the scheduler remains authoritative (spec §5.4).
    const mistyped = await pollSummary({
      assignmentId: ASSIGNMENT_ID,
      jobId: JOB_ID,
      stageIndex: 0,
      attempt: 1,
      model: 42,
      estimatedVramMb: 'big',
    });
    expect(isAssignmentWithinPolicy(config, mistyped)).toBe(true);
  });

  it('refuses models outside the operator allow-list', () => {
    const config = { modelKeys: ['astral-27b'], vramMb: 16_384 };
    expect(
      isAssignmentWithinPolicy(config, {
        assignmentId: ASSIGNMENT_ID,
        model: 'astral-27b',
      }),
    ).toBe(true);
    expect(
      isAssignmentWithinPolicy(config, {
        assignmentId: ASSIGNMENT_ID,
        model: 'other-model',
      }),
    ).toBe(false);
    // Unknown model is not grounds for a local veto; the scheduler already
    // fail-closes on its own model inventory.
    expect(
      isAssignmentWithinPolicy(config, { assignmentId: ASSIGNMENT_ID }),
    ).toBe(true);
    // An empty allow-list means "no model restriction".
    expect(
      isAssignmentWithinPolicy(
        { modelKeys: [], vramMb: 16_384 },
        { assignmentId: ASSIGNMENT_ID, model: 'other-model' },
      ),
    ).toBe(true);
  });

  it('refuses VRAM estimates above the declared budget', () => {
    const config = { modelKeys: [], vramMb: 8_000 };
    expect(
      isAssignmentWithinPolicy(config, {
        assignmentId: ASSIGNMENT_ID,
        estimatedVramMb: 8_001,
      }),
    ).toBe(false);
    expect(
      isAssignmentWithinPolicy(config, {
        assignmentId: ASSIGNMENT_ID,
        estimatedVramMb: 8_000,
      }),
    ).toBe(true);
    expect(
      isAssignmentWithinPolicy(config, {
        assignmentId: ASSIGNMENT_ID,
        estimatedVramMb: 1_000,
      }),
    ).toBe(true);
    // No estimate on the assignment means no local veto.
    expect(
      isAssignmentWithinPolicy(config, { assignmentId: ASSIGNMENT_ID }),
    ).toBe(true);
    // 0 declares no budget (see WorkerConfig.vramMb), never "zero MiB".
    expect(
      isAssignmentWithinPolicy(
        { modelKeys: [], vramMb: 0 },
        { assignmentId: ASSIGNMENT_ID, estimatedVramMb: 999_999 },
      ),
    ).toBe(true);
  });
});

describe('runWorker status wiring', () => {
  it('rejects an over-budget assignment without accepting it', async () => {
    const client = new StubLoopClient();
    const controller = new AbortController();
    client.onReject = () => controller.abort();
    const overBudget: AssignmentSummary & { estimatedVramMb: number } = {
      ...assignment,
      estimatedVramMb: 24_000,
    };
    client.pollResults = [[overBudget]];

    await runWorker(testConfig({ vramMb: 8_000 }), neverRunBackend(), client, {
      signal: controller.signal,
      pollIntervalMs: 1,
      heartbeatIntervalMs: 100_000,
      logger: silentLogger,
    });

    expect(client.calls).toContain('poll');
    expect(client.calls).not.toContain('accept');
    expect(client.rejectReasons).toEqual(['exceeds-local-policy']);
  });

  it('increments jobsCompleted and tokensProduced on completion', async () => {
    const client = new StubLoopClient();
    const controller = new AbortController();
    client.onComplete = () => controller.abort();
    client.pollResults = [[assignment]];
    const reports: SidecarStatus[] = [];

    await runWorker(
      testConfig({ modelKeys: ['astral-27b'] }),
      cannedTokens(3),
      client,
      {
        signal: controller.signal,
        pollIntervalMs: 1,
        heartbeatIntervalMs: 100_000,
        logger: silentLogger,
        status: { report: (status) => reports.push(status) },
      },
    );

    expect(client.calls).toContain('complete');
    expect(reports.some((report) => report.state === 'EXECUTING')).toBe(true);
    expect(reports.at(-1)).toMatchObject({
      state: 'IDLE',
      jobsCompleted: 1,
      tokensProduced: 3,
    });
    expect(reports.at(-1)?.jobId).toBeUndefined();
    expect(reports.at(-1)?.model).toBeUndefined();
  });

  it('drains the in-flight batch and polls nothing new when stopped mid-stage', async () => {
    const client = new StubLoopClient();
    const controller = new AbortController();
    client.onPostTokens = () => controller.abort();
    client.pollResults = [[assignment]];
    const reports: SidecarStatus[] = [];

    const stalledBackend: InferenceBackend = {
      generate(_prompt, { signal }, onToken) {
        // Exactly one full batch: posting it is what triggers the stop.
        for (let index = 0; index < 128; index += 1) {
          onToken({ token: 't', index });
        }
        return new Promise<void>((_resolve, reject) => {
          const abort = (): void => {
            const error = new Error('generation aborted');
            error.name = 'AbortError';
            reject(error);
          };
          if (signal.aborted) {
            abort();
            return;
          }
          signal.addEventListener('abort', abort, { once: true });
        });
      },
    };

    await runWorker(
      testConfig({ modelKeys: ['astral-27b'] }),
      stalledBackend,
      client,
      {
        signal: controller.signal,
        pollIntervalMs: 1,
        heartbeatIntervalMs: 100_000,
        logger: silentLogger,
        status: { report: (status) => reports.push(status) },
      },
    );

    // The started batch settled (no lost tokens) before the loop stopped...
    expect(client.postedBatches.map((batch) => batch.length)).toEqual([128]);
    // ...and the stopped loop never polled a new assignment or completed.
    expect(client.pollCount).toBe(1);
    expect(client.calls).not.toContain('complete');
    expect(client.calls).not.toContain('reject');
    expect(reports.some((report) => report.state === 'EXECUTING')).toBe(true);
    expect(reports.at(-1)).toMatchObject({
      state: 'IDLE',
      tokensProduced: 128,
    });
  });
});
