import { generateKeyPairSync } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { TokenChunk } from './backend.js';
import type { WorkerConfig } from './config.js';

/**
 * Worker-side HTTP client for the control-plane protocol
 * (worker-execution plan, Task 4).
 *
 * Rules baked in here:
 * - every request carries `x-protocol-version: 1.0`;
 * - an expired session token triggers exactly one refresh + retry. This is the
 *   only automatic retry: `/tokens` is not idempotent, so a transport failure
 *   on a token POST is surfaced to the caller and never replayed;
 * - token batches are capped at 128 chunks (server contract) and never posted
 *   concurrently by this client;
 * - errors carry status/code/path only. Prompt and token text are never logged
 *   and never included in error messages.
 */

/** Exact wire protocol version; a mismatch yields 410 from the server. */
export const PROTOCOL_VERSION = '1.0';

/** Request-level cap enforced by `POST /v1/worker/assignments/:id/tokens`. */
export const TOKEN_BATCH_MAX = 128;

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

export interface HardwareSample {
  availableRamMb: number;
  availableVramMb: number;
  gpuUtilization: number;
  temperatureC: number;
}

export interface HeartbeatResult {
  ok: boolean;
  workerId: string;
  sessionId: string;
  heartbeatTtlSeconds: number;
}

export interface CapabilitiesReport {
  cpuJson?: Record<string, unknown>;
  gpuJson?: Record<string, unknown>;
  ramTotalMb?: number;
  ramAvailableMb?: number;
  backendCapabilities?: Record<string, unknown>;
}

export interface AssignmentSummary {
  assignmentId: string;
  jobId: string;
  stageIndex: number;
  attempt: number;
}

export interface RegisteredWorker {
  workerId: string;
  sessionToken: string;
  refreshToken: string;
}

/**
 * `POST /assignments/:id/accept` result. A stale or superseded assignment
 * answers 409 (or 404 when it is not this worker's) instead of a prompt; the
 * loop must reject and move on rather than generate.
 */
export type AcceptResult =
  | {
      outcome: 'ACCEPTED';
      assignmentId: string;
      jobId: string;
      prompt: string;
      maxTokens: number;
    }
  | {
      outcome: 'NOT_ACCEPTED';
      statusCode: number;
      code: string;
    };

export interface WorkerClientOptions {
  /** Injectable for tests; defaults to the global `fetch`. */
  fetch?: typeof fetch;
  requestTimeoutMs?: number;
}

/** Non-2xx response; body contents never leave this module. */
export class WorkerHttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'WorkerHttpError';
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

async function readErrorCode(response: Response): Promise<string> {
  try {
    const body = asRecord(await response.json());
    const error = asRecord(body?.error);
    return typeof error?.code === 'string' && error.code.length > 0
      ? error.code
      : 'UNKNOWN';
  } catch {
    return 'UNKNOWN';
  }
}

function protocolError(message: string): Error {
  return new Error(`protocol violation: ${message}`);
}

/**
 * Loads the device Ed25519 keypair, generating it on first run. Only the public
 * key is sent to the control plane; the private key stays on this device for
 * the later challenge-signing milestone.
 */
export async function loadOrCreateDeviceKey(keyPath: string): Promise<string> {
  try {
    const raw = await readFile(keyPath, 'utf8');
    return parseDeviceKey(raw);
  } catch (error) {
    if ((error as { code?: unknown }).code !== 'ENOENT') {
      throw error;
    }
  }

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const file = {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey
      .export({ type: 'pkcs8', format: 'pem' })
      .toString(),
  };

  await mkdir(path.dirname(keyPath), { recursive: true });
  try {
    await writeFile(keyPath, `${JSON.stringify(file, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    return file.publicKeyPem;
  } catch (error) {
    if ((error as { code?: unknown }).code === 'EEXIST') {
      // Another worker process created the file first; use its key.
      return loadOrCreateDeviceKey(keyPath);
    }
    throw error;
  }
}

function parseDeviceKey(raw: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('device key file is not valid JSON');
  }
  const record = asRecord(parsed);
  if (
    typeof record?.publicKeyPem !== 'string' ||
    record.publicKeyPem.length === 0 ||
    typeof record.privateKeyPem !== 'string' ||
    record.privateKeyPem.length === 0
  ) {
    throw new Error('device key file is missing its Ed25519 keypair');
  }
  return record.publicKeyPem;
}

interface RequestOptions {
  authenticated: boolean;
  allowRefresh: boolean;
}

export class WorkerClient {
  private readonly config: WorkerConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;

  private sessionToken: string | null = null;
  private refreshToken: string | null = null;
  private workerId: string | null = null;
  private devicePublicKey: string | null = null;

  constructor(config: WorkerConfig, options: WorkerClientOptions = {}) {
    this.config = config;
    this.fetchImpl = options.fetch ?? fetch;
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  get id(): string | null {
    return this.workerId;
  }

  async register(): Promise<RegisteredWorker> {
    const devicePublicKey = await this.ensureDevicePublicKey();
    const result = await this.request<RegisteredWorker>(
      '/v1/worker/register',
      {
        method: 'POST',
        body: JSON.stringify({
          protocolVersion: PROTOCOL_VERSION,
          devicePublicKey,
          enrollToken: this.config.enrollToken,
        }),
      },
      { authenticated: false, allowRefresh: false },
    );

    if (
      typeof result?.workerId !== 'string' ||
      typeof result.sessionToken !== 'string' ||
      typeof result.refreshToken !== 'string'
    ) {
      throw protocolError('malformed register response');
    }

    this.workerId = result.workerId;
    this.sessionToken = result.sessionToken;
    this.refreshToken = result.refreshToken;
    return result;
  }

  async heartbeat(sample: HardwareSample): Promise<HeartbeatResult> {
    const result = await this.request<HeartbeatResult>(
      '/v1/worker/heartbeat',
      { method: 'POST', body: JSON.stringify(sample) },
      { authenticated: true, allowRefresh: true },
    );
    if (
      typeof result?.workerId !== 'string' ||
      typeof result.sessionId !== 'string' ||
      typeof result.heartbeatTtlSeconds !== 'number'
    ) {
      throw protocolError('malformed heartbeat response');
    }
    return result;
  }

  async reportCapabilities(report: CapabilitiesReport): Promise<string> {
    const result = await this.request<{ hardwareProfileId?: unknown }>(
      '/v1/worker/capabilities',
      { method: 'POST', body: JSON.stringify(report) },
      { authenticated: true, allowRefresh: true },
    );
    if (typeof result?.hardwareProfileId !== 'string') {
      throw protocolError('malformed capabilities response');
    }
    return result.hardwareProfileId;
  }

  async pollAssignments(): Promise<AssignmentSummary[]> {
    const result = await this.request<{ assignments?: unknown }>(
      '/v1/worker/assignments',
      { method: 'GET' },
      { authenticated: true, allowRefresh: true },
    );
    if (!Array.isArray(result?.assignments)) {
      throw protocolError('malformed poll response');
    }
    return result.assignments.map((entry) => {
      const record = asRecord(entry);
      if (
        typeof record?.assignmentId !== 'string' ||
        typeof record.jobId !== 'string' ||
        typeof record.stageIndex !== 'number' ||
        typeof record.attempt !== 'number'
      ) {
        throw protocolError('malformed assignment summary');
      }
      return {
        assignmentId: record.assignmentId,
        jobId: record.jobId,
        stageIndex: record.stageIndex,
        attempt: record.attempt,
      };
    });
  }

  /**
   * Accepts an assignment. 409/404 are protocol-level outcomes ("not mine, no
   * longer current, or not ready") and are returned, not thrown, so the loop
   * can reject. Any other failure is an exception.
   */
  async accept(assignmentId: string): Promise<AcceptResult> {
    const encoded = encodeURIComponent(assignmentId);
    try {
      const result = await this.request<{
        assignmentId?: unknown;
        jobId?: unknown;
        prompt?: unknown;
        maxTokens?: unknown;
      }>(
        `/v1/worker/assignments/${encoded}/accept`,
        { method: 'POST', body: '{}' },
        { authenticated: true, allowRefresh: true },
      );
      if (
        typeof result?.assignmentId !== 'string' ||
        typeof result.jobId !== 'string' ||
        typeof result.prompt !== 'string' ||
        typeof result.maxTokens !== 'number'
      ) {
        throw protocolError('malformed accept response');
      }
      return {
        outcome: 'ACCEPTED',
        assignmentId: result.assignmentId,
        jobId: result.jobId,
        prompt: result.prompt,
        maxTokens: result.maxTokens,
      };
    } catch (error) {
      if (
        error instanceof WorkerHttpError &&
        (error.statusCode === 409 || error.statusCode === 404)
      ) {
        return {
          outcome: 'NOT_ACCEPTED',
          statusCode: error.statusCode,
          code: error.code,
        };
      }
      throw error;
    }
  }

  async reject(assignmentId: string, reason: string): Promise<void> {
    const trimmed = reason.trim();
    if (trimmed.length === 0 || trimmed.length > 500) {
      throw new RangeError('reject reason must be between 1 and 500 characters');
    }
    await this.request<{ status?: unknown }>(
      `/v1/worker/assignments/${encodeURIComponent(assignmentId)}/reject`,
      { method: 'POST', body: JSON.stringify({ reason: trimmed }) },
      { authenticated: true, allowRefresh: true },
    );
  }

  /**
   * Posts one batch. The 401 → refresh → retry-once path is safe because the
   * server rejects unauthenticated requests before appending; a transport
   * failure is never retried (a retry after a lost response would 409 with
   * `INVALID_CHUNKS`).
   */
  async postTokens(
    assignmentId: string,
    chunks: TokenChunk[],
  ): Promise<number> {
    if (chunks.length === 0) {
      return 0;
    }
    if (chunks.length > TOKEN_BATCH_MAX) {
      throw new RangeError(
        `token batch exceeds ${TOKEN_BATCH_MAX} chunks`,
      );
    }
    const result = await this.request<{ accepted?: unknown }>(
      `/v1/worker/assignments/${encodeURIComponent(assignmentId)}/tokens`,
      { method: 'POST', body: JSON.stringify({ chunks }) },
      { authenticated: true, allowRefresh: true },
    );
    if (result?.accepted !== chunks.length) {
      throw protocolError('control plane accepted a different chunk count');
    }
    return result.accepted;
  }

  async complete(assignmentId: string): Promise<void> {
    const result = await this.request<{ ok?: unknown }>(
      `/v1/worker/assignments/${encodeURIComponent(assignmentId)}/complete`,
      { method: 'POST', body: '{}' },
      { authenticated: true, allowRefresh: true },
    );
    if (result?.ok !== true) {
      throw protocolError('malformed complete response');
    }
  }

  private async ensureDevicePublicKey(): Promise<string> {
    if (this.devicePublicKey === null) {
      this.devicePublicKey = await loadOrCreateDeviceKey(
        this.config.deviceKeyPath,
      );
    }
    return this.devicePublicKey;
  }

  private async refreshSession(): Promise<void> {
    const refreshToken = this.refreshToken;
    if (!refreshToken) {
      throw new Error('no refresh token available');
    }
    const result = await this.request<{
      sessionToken?: unknown;
      refreshToken?: unknown;
    }>(
      '/v1/worker/session/refresh',
      { method: 'POST', body: JSON.stringify({ refreshToken }) },
      { authenticated: false, allowRefresh: false },
    );
    if (
      typeof result?.sessionToken !== 'string' ||
      typeof result.refreshToken !== 'string'
    ) {
      throw protocolError('malformed session refresh response');
    }
    this.sessionToken = result.sessionToken;
    this.refreshToken = result.refreshToken;
  }

  private async request<T>(
    pathname: string,
    init: RequestInit,
    options: RequestOptions,
  ): Promise<T> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      'x-protocol-version': PROTOCOL_VERSION,
    };
    if (init.body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    if (options.authenticated) {
      if (!this.sessionToken) {
        throw new Error('worker is not registered');
      }
      headers.authorization = `Bearer ${this.sessionToken}`;
    }

    const method = init.method ?? 'GET';
    let response: Response;
    try {
      response = await this.fetchImpl(
        `${this.config.controlPlaneUrl}${pathname}`,
        { ...init, headers, signal: AbortSignal.timeout(this.requestTimeoutMs) },
      );
    } catch (error) {
      throw new Error(`worker request failed: ${method} ${pathname}`, {
        cause: error,
      });
    }

    if (response.status === 401 && options.authenticated && options.allowRefresh) {
      await this.refreshSession();
      return this.request<T>(pathname, init, {
        authenticated: true,
        allowRefresh: false,
      });
    }

    if (!response.ok) {
      const code = await readErrorCode(response);
      throw new WorkerHttpError(
        response.status,
        code,
        `worker request failed: ${method} ${pathname} -> ${response.status} ${code}`,
      );
    }

    try {
      return (await response.json()) as T;
    } catch {
      throw protocolError(`${method} ${pathname} returned invalid JSON`);
    }
  }
}
