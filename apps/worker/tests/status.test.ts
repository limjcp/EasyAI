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
  WorkerHttpError,
} from '../src/client.js';
import { type WorkerConfig } from '../src/config.js';
import {
  runWorker,
  type WorkerLogger,
  type WorkerLoopClient,
} from '../src/index.js';
import {
  CHAT_BODY_LIMIT_BYTES,
  isAssignmentWithinPolicy,
  startStatusServer,
  type ChatHandler,
  type SidecarStatus,
  type StatusServer,
  type WalletSnapshot,
  type WorkerChatMessage,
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

/** Contributor wallet fixture; internal non-spendable credits only. */
const WALLET: WalletSnapshot = {
  currency: 'credits',
  spendable: false,
  beta: true,
  balanceUnits: 12,
  todayEarnedUnits: 12,
  lifetimeEarnedUnits: 12,
  recent: [
    {
      id: 't1',
      kind: 'job_reward',
      amountUnits: 12,
      jobId: 'j1',
      modelKey: 'lfm3',
      createdAt: '2026-11-21T12:00:00.000Z',
    },
  ],
};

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

  wallet: WalletSnapshot | undefined;
  walletError: Error | null = null;
  walletCalls = 0;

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

  async getWallet(_limit = 20): Promise<WalletSnapshot> {
    this.calls.push('wallet');
    this.walletCalls += 1;
    if (this.walletError !== null) {
      throw this.walletError;
    }
    if (this.wallet === undefined) {
      throw new Error('no wallet snapshot configured');
    }
    return this.wallet;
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

  it('serves the reported wallet snapshot on GET /status', async () => {
    const srv = await startStatusServer('tok');
    try {
      srv.report({
        state: 'IDLE',
        jobsCompleted: 1,
        tokensProduced: 12,
        uptimeMs: 50,
        wallet: WALLET,
      });
      const response = await fetch(
        `http://127.0.0.1:${srv.port}/status`,
        { headers: { authorization: 'Bearer tok' } },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        state: 'IDLE',
        jobsCompleted: 1,
        tokensProduced: 12,
        uptimeMs: 50,
        wallet: WALLET,
      });
    } finally {
      await srv.close();
    }
  });

  it('omits wallet from GET /status when none has been reported', async () => {
    const srv = await startStatusServer('tok');
    try {
      srv.report({
        state: 'IDLE',
        jobsCompleted: 0,
        tokensProduced: 0,
        uptimeMs: 0,
      });
      const response = await fetch(
        `http://127.0.0.1:${srv.port}/status`,
        { headers: { authorization: 'Bearer tok' } },
      );
      const payload = (await response.json()) as Record<string, unknown>;
      expect(payload).not.toHaveProperty('wallet');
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

describe('POST /chat', () => {
  const CHAT_PATH = '/chat';
  const CHAT_MESSAGES: WorkerChatMessage[] = [
    { role: 'user', content: 'Why do leases expire?' },
  ];
  const CHAT_RESULT = { output: 'Because the worker may vanish.', remaining: 9, limit: 10 };

  function chatServer(
    chat: ChatHandler,
  ): Promise<StatusServer> {
    return startStatusServer('tok', { chat });
  }

  function workerError(
    statusCode: number,
    code: string,
    upstreamMessage?: string,
  ): Error {
    return Object.assign(new Error('upstream failure'), {
      statusCode,
      code,
      upstreamMessage,
    });
  }

  async function postChat(
    port: number,
    body: unknown,
    authorization = 'Bearer tok',
  ): Promise<Response> {
    return fetch(`http://127.0.0.1:${port}${CHAT_PATH}`, {
      method: 'POST',
      headers: {
        authorization,
        'content-type': 'application/json',
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }

  it('requires the launch token', async () => {
    const chat = vi.fn(async () => CHAT_RESULT);
    const srv = await chatServer({ hasSession: true, chat });
    try {
      const response = await postChat(
        srv.port,
        { messages: CHAT_MESSAGES },
        'Bearer nope',
      );
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({
        error: { code: 'UNAUTHORIZED' },
      });
      expect(chat).not.toHaveBeenCalled();
    } finally {
      await srv.close();
    }
  });

  it('refuses a non-POST /chat', async () => {
    const chat = vi.fn(async () => CHAT_RESULT);
    const srv = await chatServer({ hasSession: true, chat });
    try {
      const response = await fetch(`http://127.0.0.1:${srv.port}${CHAT_PATH}`, {
        headers: { authorization: 'Bearer tok' },
      });
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('POST');
      expect(chat).not.toHaveBeenCalled();
    } finally {
      await srv.close();
    }
  });

  it('answers 503 NO_SESSION without a session and never proxies', async () => {
    const chat = vi.fn(async () => CHAT_RESULT);
    const srv = await chatServer({ hasSession: false, chat });
    try {
      const response = await postChat(srv.port, { messages: CHAT_MESSAGES });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: { code: 'NO_SESSION', message: 'Start the worker first.' },
      });
      expect(chat).not.toHaveBeenCalled();
    } finally {
      await srv.close();
    }
  });

  it('answers 503 NO_SESSION when no chat handler is configured', async () => {
    const srv = await startStatusServer('tok');
    try {
      const response = await postChat(srv.port, { messages: CHAT_MESSAGES });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: { code: 'NO_SESSION', message: 'Start the worker first.' },
      });
    } finally {
      await srv.close();
    }
  });

  it('returns the handler result and passes the transcript through', async () => {
    const chat = vi.fn(async (_messages: WorkerChatMessage[]) => CHAT_RESULT);
    const srv = await chatServer({ hasSession: true, chat });
    try {
      const response = await postChat(srv.port, { messages: CHAT_MESSAGES });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(CHAT_RESULT);
      expect(chat).toHaveBeenCalledTimes(1);
      expect(chat).toHaveBeenCalledWith(CHAT_MESSAGES);
    } finally {
      await srv.close();
    }
  });

  it('keeps a spent daily allowance as 429 with its message', async () => {
    const chat = vi.fn(async () => {
      throw workerError(
        429,
        'WORKER_CHAT_LIMIT_REACHED',
        "Today's free messages are used up. It resets at midnight UTC.",
      );
    });
    const srv = await chatServer({ hasSession: true, chat });
    try {
      const response = await postChat(srv.port, { messages: CHAT_MESSAGES });
      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({
        error: {
          code: 'WORKER_CHAT_LIMIT_REACHED',
          message:
            "Today's free messages are used up. It resets at midnight UTC.",
        },
      });
    } finally {
      await srv.close();
    }
  });

  it('keeps no-capacity as 503 with its code and message', async () => {
    const chat = vi.fn(async () => {
      throw workerError(
        503,
        'NO_CAPACITY',
        'No contributor is online right now. Your free message was not used.',
      );
    });
    const srv = await chatServer({ hasSession: true, chat });
    try {
      const response = await postChat(srv.port, { messages: CHAT_MESSAGES });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: {
          code: 'NO_CAPACITY',
          message:
            'No contributor is online right now. Your free message was not used.',
        },
      });
    } finally {
      await srv.close();
    }
  });

  it('collapses an unknown proxy failure to 502 CHAT_FAILED', async () => {
    const chat = vi.fn(async () => {
      throw new Error('socket hang up');
    });
    const srv = await chatServer({ hasSession: true, chat });
    try {
      const response = await postChat(srv.port, { messages: CHAT_MESSAGES });
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({
        error: {
          code: 'CHAT_FAILED',
          message: 'The reply failed. Try again in a moment.',
        },
      });
    } finally {
      await srv.close();
    }
  });

  it('rejects malformed JSON with 400', async () => {
    const chat = vi.fn(async () => CHAT_RESULT);
    const srv = await chatServer({ hasSession: true, chat });
    try {
      const response = await postChat(srv.port, '{"messages":');
      expect(response.status).toBe(400);
      expect((await response.json()) as { error: { code: string } }).toMatchObject({
        error: { code: 'VALIDATION_FAILED' },
      });
      expect(chat).not.toHaveBeenCalled();
    } finally {
      await srv.close();
    }
  });

  it('rejects a body over 64 KiB with 413', async () => {
    const chat = vi.fn(async () => CHAT_RESULT);
    const srv = await chatServer({ hasSession: true, chat });
    try {
      const huge = JSON.stringify({
        messages: [{ role: 'user', content: 'x'.repeat(CHAT_BODY_LIMIT_BYTES) }],
      });
      const response = await postChat(srv.port, huge);
      expect(response.status).toBe(413);
      expect((await response.json()) as { error: { code: string } }).toMatchObject({
        error: { code: 'PAYLOAD_TOO_LARGE' },
      });
      expect(chat).not.toHaveBeenCalled();
    } finally {
      await srv.close();
    }
  });

  it('never logs the prompt text', async () => {
    const chat = vi.fn(async () => CHAT_RESULT);
    const srv = await chatServer({ hasSession: true, chat });
    const spies = [
      vi.spyOn(console, 'info'),
      vi.spyOn(console, 'warn'),
      vi.spyOn(console, 'error'),
      vi.spyOn(console, 'log'),
    ];
    try {
      await postChat(srv.port, {
        messages: [{ role: 'user', content: 'secret-prompt-marker' }],
      });
      for (const spy of spies) {
        for (const call of spy.mock.calls) {
          expect(JSON.stringify(call)).not.toContain('secret-prompt-marker');
        }
      }
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
      await srv.close();
    }
  });
});

describe('WorkerClient.chat', () => {
  const CHAT_RESULT = { output: 'hello', remaining: 9, limit: 10 };
  const CHAT_BODY = {
    id: 'chatcmpl-job-1',
    object: 'chat.completion',
    model: 'lfm3/r1',
    choices: [{ message: { role: 'assistant', content: 'hello' } }],
    output: 'hello',
    workerChat: { limit: 10, remaining: 9, used: 1 },
  };

  function chatClient(
    handler: (
      url: string,
      init: RequestInit | undefined,
    ) => Promise<Response>,
    overrides: Partial<WorkerConfig> = {},
  ): WorkerClient {
    return new WorkerClient(
      testConfig({ controlPlaneUrl: 'https://control.test', ...overrides }),
      { requestTimeoutMs: 1_000, fetch: handler as unknown as typeof fetch },
    );
  }

  it('posts the transcript with the session token and a 180s budget', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const client = chatClient(async (url, init) => {
      if (url.endsWith('/v1/worker/session/refresh')) {
        return jsonResponse({
          sessionToken: 'session-1',
          refreshToken: 'refresh-2',
        });
      }
      calls.push({ url, init: init ?? {} });
      return jsonResponse(CHAT_BODY);
    });

    try {
      await client.resumeSession('refresh-1');
      const result = await client.chat([{ role: 'user', content: 'hi' }]);

      expect(result).toEqual(CHAT_RESULT);
      expect(calls).toHaveLength(1);
      const call = calls[0]!;
      expect(call.url).toBe(
        'https://control.test/v1/worker/chat/completions',
      );
      expect(call.init.method).toBe('POST');
      expect(
        (call.init.headers as Record<string, string>).authorization,
      ).toBe('Bearer session-1');
      expect(JSON.parse(String(call.init.body))).toEqual({
        messages: [{ role: 'user', content: 'hi' }],
      });
      // The configured 1 s default stays for every other call; chat alone
      // gets 180 s.
      expect(timeoutSpy).toHaveBeenCalledWith(1_000);
      expect(timeoutSpy).toHaveBeenCalledWith(180_000);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('preserves the upstream status, code, and message', async () => {
    const client = chatClient(async (url) => {
      if (url.endsWith('/v1/worker/session/refresh')) {
        return jsonResponse({
          sessionToken: 'session-1',
          refreshToken: 'refresh-2',
        });
      }
      return jsonResponse(
        {
          error: {
            code: 'WORKER_CHAT_LIMIT_REACHED',
            message:
              "Today's free messages are used up. It resets at midnight UTC.",
          },
        },
        429,
      );
    });

    await client.resumeSession('refresh-1');
    const error = await client
      .chat([{ role: 'user', content: 'hi' }])
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(WorkerHttpError);
    const httpError = error as WorkerHttpError;
    expect(httpError.statusCode).toBe(429);
    expect(httpError.code).toBe('WORKER_CHAT_LIMIT_REACHED');
    expect(httpError.upstreamMessage).toBe(
      "Today's free messages are used up. It resets at midnight UTC.",
    );
  });

  it('rejects malformed replies without echoing them', async () => {
    const malformed: unknown[] = [
      {},
      { output: 42, workerChat: { remaining: 9, limit: 10 } },
      { output: 'hi' },
      { output: 'hi', workerChat: { remaining: 11, limit: 10 } },
      { output: 'hi', workerChat: { remaining: '9', limit: 10 } },
      { output: 'hi', workerChat: { remaining: 9, limit: 0 } },
    ];

    for (const body of malformed) {
      let chatCalls = 0;
      const client = chatClient(async (url) => {
        if (url.endsWith('/v1/worker/session/refresh')) {
          return jsonResponse({
            sessionToken: 'session-1',
            refreshToken: 'refresh-2',
          });
        }
        chatCalls += 1;
        return jsonResponse(body);
      });

      await client.resumeSession('refresh-1');
      await expect(
        client.chat([{ role: 'user', content: 'hi' }]),
      ).rejects.toThrow('chat response is invalid');
      expect(chatCalls).toBe(1);
    }
  });

  it('does not retry a transport failure or a 429', async () => {
    // A lost response may already have consumed one daily message: a replay
    // would spend the allowance twice.
    let chatCalls = 0;
    const transport = chatClient(async (url) => {
      if (url.endsWith('/v1/worker/session/refresh')) {
        return jsonResponse({
          sessionToken: 'session-1',
          refreshToken: 'refresh-2',
        });
      }
      chatCalls += 1;
      throw new TypeError('network down');
    });
    await transport.resumeSession('refresh-1');
    await expect(
      transport.chat([{ role: 'user', content: 'hi' }]),
    ).rejects.toThrow('worker request failed: POST /v1/worker/chat/completions');
    expect(chatCalls).toBe(1);

    chatCalls = 0;
    const limited = chatClient(async (url) => {
      if (url.endsWith('/v1/worker/session/refresh')) {
        return jsonResponse({
          sessionToken: 'session-1',
          refreshToken: 'refresh-2',
        });
      }
      chatCalls += 1;
      return jsonResponse(
        { error: { code: 'WORKER_CHAT_LIMIT_REACHED' } },
        429,
      );
    });
    await limited.resumeSession('refresh-1');
    await expect(
      limited.chat([{ role: 'user', content: 'hi' }]),
    ).rejects.toBeInstanceOf(WorkerHttpError);
    expect(chatCalls).toBe(1);
  });

  it('refreshes once on a 401 and retries the chat', async () => {
    let chatCalls = 0;
    const client = chatClient(async (url) => {
      if (url.endsWith('/v1/worker/session/refresh')) {
        return jsonResponse({
          sessionToken: 'session-2',
          refreshToken: 'refresh-3',
        });
      }
      chatCalls += 1;
      if (chatCalls === 1) {
        return jsonResponse({ error: { code: 'UNAUTHORIZED' } }, 401);
      }
      return jsonResponse(CHAT_BODY);
    });

    await client.resumeSession('refresh-1');
    await expect(
      client.chat([{ role: 'user', content: 'hi' }]),
    ).resolves.toEqual(CHAT_RESULT);
    // One rejected attempt plus the single post-refresh retry.
    expect(chatCalls).toBe(2);
  });

  it('satisfies the sidecar chat handler structurally', () => {
    const handler: ChatHandler = new WorkerClient(testConfig());
    expect(handler.hasSession).toBe(false);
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

describe('WorkerClient.getWallet', () => {
  it('fetches the wallet with the session token', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = new WorkerClient(
      testConfig({ controlPlaneUrl: 'https://control.test' }),
      {
        requestTimeoutMs: 1_000,
        fetch: async (url, init) => {
          const href = String(url);
          if (href.endsWith('/v1/worker/session/refresh')) {
            return new Response(
              JSON.stringify({
                sessionToken: 'session-1',
                refreshToken: 'refresh-2',
              }),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              },
            );
          }
          if (!href.includes('/v1/worker/wallet')) {
            throw new Error(`unexpected request ${href}`);
          }
          calls.push({ url: href, init: init ?? {} });
          return new Response(JSON.stringify(WALLET), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      },
    );

    await client.resumeSession('refresh-1');
    await expect(client.getWallet(20)).resolves.toEqual(WALLET);

    const walletCall = calls.find((call) =>
      call.url.includes('/v1/worker/wallet'),
    );
    if (!walletCall) throw new Error('wallet request was not made');
    expect(walletCall.url).toBe(
      'https://control.test/v1/worker/wallet?limit=20',
    );
    expect(
      (walletCall.init.headers as Record<string, string>).authorization,
    ).toBe('Bearer session-1');
  });

  it('rejects malformed wallet responses without echoing them', async () => {
    const malformed: unknown[] = [
      { ...WALLET, spendable: true },
      { ...WALLET, balanceUnits: '12' },
      { ...WALLET, recent: 'none' },
      { ...WALLET, recent: [{ ...WALLET.recent[0], kind: 'transfer' }] },
      { ...WALLET, recent: [{ ...WALLET.recent[0], amountUnits: -1 }] },
    ];

    for (const body of malformed) {
      const calls: string[] = [];
      const client = new WorkerClient(
        testConfig({ controlPlaneUrl: 'https://control.test' }),
        {
          requestTimeoutMs: 1_000,
          fetch: async (url) => {
            const href = String(url);
            if (href.endsWith('/v1/worker/session/refresh')) {
              return jsonResponse({
                sessionToken: 'session-1',
                refreshToken: 'refresh-2',
              });
            }
            calls.push(href);
            return jsonResponse(body);
          },
        },
      );

      await client.resumeSession('refresh-1');
      await expect(client.getWallet()).rejects.toThrow(
        'wallet response is invalid',
      );
      expect(calls).toEqual([
        'https://control.test/v1/worker/wallet?limit=20',
      ]);
    }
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

  it('publishes the wallet snapshot and refreshes after completion', async () => {
    const client = new StubLoopClient();
    client.wallet = WALLET;
    const controller = new AbortController();
    client.onComplete = () => controller.abort();
    client.pollResults = [[assignment]];
    const reports: SidecarStatus[] = [];

    await runWorker(
      testConfig({ modelKeys: ['astral-27b'] }),
      cannedTokens(1),
      client,
      {
        signal: controller.signal,
        pollIntervalMs: 1,
        heartbeatIntervalMs: 100_000,
        logger: silentLogger,
        status: { report: (status) => reports.push(status) },
      },
    );

    expect(
      reports.some((report) => report.wallet?.balanceUnits === 12),
    ).toBe(true);
    const completeIndex = client.calls.indexOf('complete');
    expect(completeIndex).toBeGreaterThanOrEqual(0);
    expect(client.calls.slice(completeIndex + 1)).toContain('wallet');
  });

  it('keeps the last wallet snapshot when a refresh fails', async () => {
    const client = new StubLoopClient();
    client.wallet = WALLET;
    const controller = new AbortController();
    client.onComplete = () => {
      client.walletError = new Error('wallet unavailable');
      controller.abort();
    };
    client.pollResults = [[assignment]];
    const reports: SidecarStatus[] = [];

    await expect(
      runWorker(
        testConfig({ modelKeys: ['astral-27b'] }),
        cannedTokens(1),
        client,
        {
          signal: controller.signal,
          pollIntervalMs: 1,
          heartbeatIntervalMs: 100_000,
          logger: silentLogger,
          status: { report: (status) => reports.push(status) },
        },
      ),
    ).resolves.toBeUndefined();

    expect(client.calls).toContain('complete');
    expect(client.walletCalls).toBeGreaterThanOrEqual(2);
    expect(reports.at(-1)?.wallet).toEqual(WALLET);
  });
});
