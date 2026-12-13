import { generateKeyPairSync } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_SAMPLING,
  type SamplingOptions,
  type TokenChunk,
} from './backend.js';
import { advertisedBackend, type WorkerConfig } from './config.js';
import type {
  WalletEvent,
  WalletSnapshot,
  WorkerChatMessage,
  WorkerChatResult,
} from './status.js';

/**
 * Worker-side HTTP client for the control-plane protocol
 * (worker-execution plan, Task 4).
 *
 * Rules baked in here:
 * - every request carries `x-protocol-version: 1.0`;
 * - an expired session token triggers exactly one refresh + retry. This is the
 *   only automatic retry: `/tokens` and `/v1/worker/chat/completions` are not
 *   idempotent, so a transport failure is surfaced to the caller and never
 *   replayed; a lost chat response may already have consumed a daily message;
 * - token batches are capped at 128 chunks (server contract) and never posted
 *   concurrently by this client;
 * - errors carry status/code/path plus the server's own `{error:{code,message}}`
 *   sentence (worker chat forwards the daily-limit / no-capacity reason to the
 *   UI); prompt and token text are never logged and never included in error
 *   messages.
 */

/** Exact wire protocol version; a mismatch yields 410 from the server. */
export const PROTOCOL_VERSION = '1.0';

/** Request-level cap enforced by `POST /v1/worker/assignments/:id/tokens`. */
export const TOKEN_BATCH_MAX = 128;

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

/**
 * Budget for one worker chat completion (design §"Sidecar and Rust"): the
 * server job deadline is 120 s and a pipeline plan may take longer, so chat is
 * the only request allowed past the 15 s default.
 */
export const CHAT_TIMEOUT_MS = 180_000;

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
  backendCapabilities?: BackendCapabilities;
}

/**
 * `backendCapabilities` is how the scheduler learns a worker's pipeline role,
 * llama.cpp build, and dialable RPC address. All pipeline fields are optional
 * on the wire; single-worker flow reports none of them and stays unchanged.
 */
export interface BackendCapabilities {
  models?: string[];
  backend?: string;
  role?: string;
  llamacppBuild?: string;
  rpcListenAddr?: string;
  protocolVersion?: string;
  maxTokensPerBatch?: number;
  processRssMb?: number;
  [key: string]: unknown;
}

export interface AssignmentSummary {
  assignmentId: string;
  jobId: string;
  stageIndex: number;
  attempt: number;
  /**
   * Optional policy hints from the poll view (parked follow-ups, Task 1):
   * the model key and the weights-only VRAM estimate. Both are absent when
   * the server cannot resolve them; the local gate then stays open.
   */
  model?: string;
  estimatedVramMb?: number;
}

export interface RegisteredWorker {
  workerId: string;
  sessionToken: string;
  refreshToken: string;
  /** Present on a fresh registration; absent on recovery/resume responses. */
  recoveryCode?: string;
}

/**
 * Pipeline accept block (pipeline-parallel plan, Task 2). The block is optional
 * on the wire: absent means the existing single-worker flow. `front` carries
 * the prompt plus the GGUF identity and RPC peers; `rpc` carries the shard
 * range and NO prompt (an RPC worker never sees prompt or token text).
 */
export interface PipelineRpcPeer {
  assignmentId: string;
  address: string;
}

export interface PipelineFrontInfo {
  role: 'front';
  rpcPeers: PipelineRpcPeer[];
  ggufSha256: string;
  ggufSizeBytes: number;
  llamacppBuild?: string;
}

export interface PipelineRpcInfo {
  role: 'rpc';
  shardKey: string;
  firstLayer: number;
  lastLayer: number;
  llamacppBuild?: string;
}

export type PipelineInfo = PipelineFrontInfo | PipelineRpcInfo;

export interface AcceptedSingleAssignment {
  outcome: 'ACCEPTED';
  assignmentId: string;
  jobId: string;
  prompt: string;
  maxTokens: number;
  /**
   * Resolved sampling from the accept response. Absent when an older server
   * sends none; the loop substitutes `DEFAULT_SAMPLING` in that case.
   */
  sampling?: SamplingOptions;
  pipeline?: undefined;
}

export interface AcceptedFrontAssignment {
  outcome: 'ACCEPTED';
  assignmentId: string;
  jobId: string;
  prompt: string;
  maxTokens: number;
  /** Resolved sampling; absent from older servers (see single flow). */
  sampling?: SamplingOptions;
  pipeline: PipelineFrontInfo;
}

export interface AcceptedRpcAssignment {
  outcome: 'ACCEPTED';
  assignmentId: string;
  jobId: string;
  pipeline: PipelineRpcInfo;
}

export type AcceptedAssignment =
  | AcceptedSingleAssignment
  | AcceptedFrontAssignment
  | AcceptedRpcAssignment;

/**
 * Role guards. The server's `pipeline` block is optional, so role branching
 * must fail closed to the single flow rather than guess.
 */
export function isRpcAssignment(
  value: AcceptedAssignment,
): value is AcceptedRpcAssignment {
  return value.pipeline?.role === 'rpc';
}

export function isFrontAssignment(
  value: AcceptedAssignment,
): value is AcceptedFrontAssignment {
  return value.pipeline?.role === 'front';
}

/**
 * `POST /assignments/:id/accept` result. A stale or superseded assignment
 * answers 409 (or 404 when it is not this worker's) instead of a prompt; the
 * loop must reject and move on rather than generate.
 */
export type AcceptResult =
  | AcceptedAssignment
  | {
      outcome: 'NOT_ACCEPTED';
      statusCode: number;
      code: string;
    };

export interface WorkerClientOptions {
  /** Injectable for tests; defaults to the global `fetch`. */
  fetch?: typeof fetch;
  requestTimeoutMs?: number;
  /**
   * Persists a rotated refresh token (native worker app, R-1). The sidecar
   * wires this to the 0600 file next to the device key so a later launch can
   * re-authenticate without the single-use `ENROLL_TOKEN`. The initial token
   * returned by `register` is persisted by `establishSession`; this hook
   * covers every later rotation. The enroll token is never passed here.
   */
  onRefreshToken?: (refreshToken: string) => void | Promise<void>;
}

/** Non-2xx response; the code and the server's own error sentence are kept. */
export class WorkerHttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    /**
     * The control plane's `{ error: { message } }` copy. It is server-generated
     * user copy (never a prompt or token), forwarded so the sidecar can answer
     * 429/503 with the honest reason instead of a generic failure.
     */
    readonly upstreamMessage?: string,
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

interface WorkerErrorBody {
  code: string;
  message?: string;
}

async function readErrorBody(response: Response): Promise<WorkerErrorBody> {
  try {
    const body = asRecord(await response.json());
    const error = asRecord(body?.error);
    const code =
      typeof error?.code === 'string' && error.code.length > 0
        ? error.code
        : 'UNKNOWN';
    const message =
      typeof error?.message === 'string' && error.message.trim().length > 0
        ? error.message.trim()
        : undefined;
    return message === undefined ? { code } : { code, message };
  } catch {
    return { code: 'UNKNOWN' };
  }
}

function protocolError(message: string): Error {
  return new Error(`protocol violation: ${message}`);
}

function requireNonEmptyString(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string {
  const value = record[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw protocolError(`malformed accept ${label}`);
  }
  return value;
}

function optionalNonEmptyString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw protocolError('malformed accept pipeline block');
  }
  return value;
}

function requireLayer(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw protocolError('malformed accept pipeline shard range');
  }
  return value;
}

/**
 * Parses the optional `pipeline` block into a discriminated union. Absent
 * means the existing single-worker response; any present-but-malformed block
 * is a protocol violation (fail closed) so the loop never guesses a role.
 */
export function parsePipelineBlock(value: unknown): PipelineInfo | undefined {
  if (value === undefined) {
    return undefined;
  }
  const record = asRecord(value);
  if (record === null) {
    throw protocolError('malformed accept pipeline block');
  }

  if (record.role === 'front') {
    if (!Array.isArray(record.rpcPeers)) {
      throw protocolError('malformed accept pipeline peers');
    }
    const rpcPeers = record.rpcPeers.map((entry) => {
      const peer = asRecord(entry);
      if (peer === null) {
        throw protocolError('malformed accept pipeline peer');
      }
      return {
        assignmentId: requireNonEmptyString(peer, 'assignmentId', 'pipeline peer'),
        address: requireNonEmptyString(peer, 'address', 'pipeline peer'),
      };
    });
    const ggufSha256 = requireNonEmptyString(
      record,
      'ggufSha256',
      'pipeline GGUF hash',
    );
    if (!/^[0-9a-f]{64}$/i.test(ggufSha256)) {
      throw protocolError('malformed accept pipeline GGUF hash');
    }
    const size = record.ggufSizeBytes;
    if (
      typeof size !== 'number' ||
      !Number.isSafeInteger(size) ||
      size < 0
    ) {
      throw protocolError('malformed accept pipeline GGUF size');
    }
    const llamacppBuild = optionalNonEmptyString(record, 'llamacppBuild');
    return {
      role: 'front',
      rpcPeers,
      ggufSha256,
      ggufSizeBytes: size,
      ...(llamacppBuild === undefined ? {} : { llamacppBuild }),
    };
  }

  if (record.role === 'rpc') {
    const firstLayer = requireLayer(record, 'firstLayer');
    const lastLayer = requireLayer(record, 'lastLayer');
    if (lastLayer < firstLayer) {
      throw protocolError('malformed accept pipeline shard range');
    }
    const llamacppBuild = optionalNonEmptyString(record, 'llamacppBuild');
    return {
      role: 'rpc',
      shardKey: requireNonEmptyString(record, 'shardKey', 'pipeline shard key'),
      firstLayer,
      lastLayer,
      ...(llamacppBuild === undefined ? {} : { llamacppBuild }),
    };
  }

  throw protocolError('malformed accept pipeline role');
}

function samplingNumberField(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw protocolError('malformed accept sampling block');
  }
  return value;
}

/**
 * Parses the optional `sampling` block on the accept response (additive
 * chat-template-fix field; older servers omit it entirely). Absent means the
 * official defaults (`DEFAULT_SAMPLING`). Present-but-malformed is a protocol
 * violation (fail closed, like the pipeline block); missing individual
 * numeric fields fall back to the defaults, and the always-on ChatML stops
 * are unioned ahead of any caller stops. Values are shape-checked, not
 * clamped — clamping is the server's resolution step.
 */
export function parseSamplingBlock(value: unknown): SamplingOptions {
  if (value === undefined) {
    return { ...DEFAULT_SAMPLING, stop: [...DEFAULT_SAMPLING.stop] };
  }
  const record = asRecord(value);
  if (record === null) {
    throw protocolError('malformed accept sampling block');
  }
  const temperature =
    samplingNumberField(record, 'temperature') ?? DEFAULT_SAMPLING.temperature;
  const top_k = samplingNumberField(record, 'top_k') ?? DEFAULT_SAMPLING.top_k;
  const repetitionPenalty =
    samplingNumberField(record, 'repetitionPenalty') ??
    DEFAULT_SAMPLING.repetitionPenalty;
  const top_p = samplingNumberField(record, 'top_p');

  let stop = [...DEFAULT_SAMPLING.stop];
  if (record.stop !== undefined) {
    if (!Array.isArray(record.stop)) {
      throw protocolError('malformed accept sampling block');
    }
    for (const entry of record.stop) {
      if (typeof entry !== 'string' || entry.length === 0) {
        throw protocolError('malformed accept sampling block');
      }
      if (!stop.includes(entry)) {
        stop.push(entry);
      }
    }
  }

  return {
    temperature,
    top_k,
    repetitionPenalty,
    ...(top_p === undefined ? {} : { top_p }),
    stop,
  };
}

/**
 * Wallet parsing errors must not be mistaken for protocol violations of the
 * job flow, and must not echo the payload: the snapshot may carry ledger ids
 * that are not this worker's business to log.
 */
function invalidWallet(): Error {
  return new Error('wallet response is invalid');
}

function walletUnits(
  record: Record<string, unknown>,
  key: string,
): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidWallet();
  }
  return value;
}

function optionalWalletString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw invalidWallet();
  }
  return value;
}

/**
 * Strict parser for `GET /v1/worker/wallet`. Every field and every recent
 * event is checked because the snapshot is republished on the sidecar status
 * endpoint without further validation. Malformed data is rejected whole, never
 * partially trusted.
 */
export function parseWalletSnapshot(value: unknown): WalletSnapshot {
  const record = asRecord(value);
  if (
    record === null ||
    record.currency !== 'credits' ||
    record.spendable !== false ||
    record.beta !== true ||
    !Array.isArray(record.recent)
  ) {
    throw invalidWallet();
  }

  const recent: WalletEvent[] = record.recent.map((entry) => {
    const event = asRecord(entry);
    if (event === null) {
      throw invalidWallet();
    }
    const id = event.id;
    const kind = event.kind;
    const createdAt = event.createdAt;
    if (typeof id !== 'string' || id.length === 0) {
      throw invalidWallet();
    }
    if (kind !== 'job_reward' && kind !== 'uptime_bonus') {
      throw invalidWallet();
    }
    if (
      typeof createdAt !== 'string' ||
      Number.isNaN(Date.parse(createdAt))
    ) {
      throw invalidWallet();
    }
    const jobId = optionalWalletString(event, 'jobId');
    const modelKey = optionalWalletString(event, 'modelKey');
    return {
      id,
      kind,
      amountUnits: walletUnits(event, 'amountUnits'),
      ...(jobId === undefined ? {} : { jobId }),
      ...(modelKey === undefined ? {} : { modelKey }),
      createdAt,
    };
  });

  return {
    currency: 'credits',
    spendable: false,
    beta: true,
    balanceUnits: walletUnits(record, 'balanceUnits'),
    todayEarnedUnits: walletUnits(record, 'todayEarnedUnits'),
    lifetimeEarnedUnits: walletUnits(record, 'lifetimeEarnedUnits'),
    recent,
  };
}

/**
 * Malformed chat responses are rejected whole. Like the wallet parser, the
 * error never echoes the payload (the reply text is the user's content).
 */
function invalidChat(): Error {
  return new Error('chat response is invalid');
}

function chatAllowance(
  record: Record<string, unknown> | null,
  key: string,
): number {
  const value = record?.[key];
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw invalidChat();
  }
  return value;
}

/**
 * Strict parser for `POST /v1/worker/chat/completions` (worker-chat design,
 * Task 2). The server returns a normal `chat.completion` with a non-billable
 * `workerChat` quota block; the sidecar only forwards `output`, `remaining`,
 * and `limit`, so those three are required and everything else is dropped.
 *
 * A flat `{ output, remaining, limit }` body is also accepted: the sidecar's
 * own contract is exactly that shape, and the proxy must not invent a wrapper
 * the worker chat route does not send.
 */
export function parseWorkerChatResult(value: unknown): WorkerChatResult {
  const record = asRecord(value);
  if (record === null || typeof record.output !== 'string') {
    throw invalidChat();
  }
  const quota = asRecord(record.workerChat);
  const source = quota ?? record;
  const remaining = chatAllowance(source, 'remaining');
  const limit = chatAllowance(source, 'limit');
  if (limit === 0 || remaining > limit) {
    throw invalidChat();
  }
  return { output: record.output, remaining, limit };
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
  private readonly onRefreshToken:
    | ((refreshToken: string) => void | Promise<void>)
    | undefined;

  private sessionToken: string | null = null;
  private refreshToken: string | null = null;
  private workerId: string | null = null;
  private devicePublicKey: string | null = null;

  constructor(config: WorkerConfig, options: WorkerClientOptions = {}) {
    this.config = config;
    this.fetchImpl = options.fetch ?? fetch;
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.onRefreshToken = options.onRefreshToken;
  }

  get id(): string | null {
    return this.workerId;
  }

  /**
   * Whether this client holds an in-memory session token. The sidecar's
   * `POST /revoke` uses this to answer 503 without contacting the server when
   * there is nothing to revoke yet.
   */
  get hasSession(): boolean {
    return this.sessionToken !== null;
  }

  async register(): Promise<RegisteredWorker> {
    const enrollToken = this.config.enrollToken?.trim();
    if (enrollToken === undefined || enrollToken.length === 0) {
      throw new Error(
        'ENROLL_TOKEN is required to enroll a new device; use resumeSession for a saved session',
      );
    }
    const devicePublicKey = await this.ensureDevicePublicKey();
    const result = await this.request<RegisteredWorker>(
      '/v1/worker/register',
      {
        method: 'POST',
        body: JSON.stringify({
          protocolVersion: PROTOCOL_VERSION,
          devicePublicKey,
          enrollToken,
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

  /**
   * Restores an existing worker/wallet on a new install using its one-time
   * backup code. The server rotates the device key, ends old sessions, and
   * returns a fresh session/refresh pair. The recovery code itself is written
   * by `establishSession`, not by the client.
   */
  async recover(recoveryCode: string): Promise<RegisteredWorker> {
    const code = recoveryCode.trim();
    if (code.length === 0) {
      throw new Error('RECOVERY_CODE is required to restore a saved worker');
    }
    const devicePublicKey = await this.ensureDevicePublicKey();
    const result = await this.request<RegisteredWorker>(
      '/v1/worker/recover',
      {
        method: 'POST',
        body: JSON.stringify({
          protocolVersion: PROTOCOL_VERSION,
          devicePublicKey,
          recoveryCode: code,
        }),
      },
      { authenticated: false, allowRefresh: false },
    );

    if (
      typeof result?.workerId !== 'string' ||
      typeof result.sessionToken !== 'string' ||
      typeof result.refreshToken !== 'string'
    ) {
      throw protocolError('malformed recover response');
    }

    this.workerId = result.workerId;
    this.sessionToken = result.sessionToken;
    this.refreshToken = result.refreshToken;
    return result;
  }

  /**
   * Retires this device on the control plane (`POST /v1/worker/revoke-self`,
   * parked follow-ups Task 3). Uses the in-memory session token only; it adds
   * no new persisted credential. A failure propagates so the desktop core
   * keeps the local credentials and shows the error.
   */
  async revokeSelf(): Promise<void> {
    const result = await this.request<{ status?: unknown }>(
      '/v1/worker/revoke-self',
      { method: 'POST', body: '{}' },
      { authenticated: true, allowRefresh: true },
    );
    if (result?.status !== 'revoked') {
      throw protocolError('malformed revoke response');
    }
  }

  /**
   * Token-less start (R-1): exchanges the persisted refresh token for a fresh
   * session using the existing `/v1/worker/session/refresh` route. The worker
   * id is not part of that response, so `id` stays `null` until the next
   * enroll; nothing in the loop depends on it.
   */
  async resumeSession(refreshToken: string): Promise<void> {
    const token = refreshToken.trim();
    if (token.length === 0) {
      throw new Error('saved refresh token is empty');
    }
    this.refreshToken = token;
    await this.refreshSession();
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
    // Role/build/address are properties of this process, not of the caller's
    // report; merging them here guarantees every capabilities post advertises
    // what the pipeline scheduler matches on.
    const backendCapabilities: BackendCapabilities = {
      ...(report.backendCapabilities ?? {}),
      role: this.config.role,
      backend: advertisedBackend(this.config),
      ...(this.config.llamacppBuild === undefined
        ? {}
        : { llamacppBuild: this.config.llamacppBuild }),
      ...(this.config.rpcAdvertiseAddr === undefined
        ? {}
        : { rpcListenAddr: this.config.rpcAdvertiseAddr }),
    };
    const result = await this.request<{ hardwareProfileId?: unknown }>(
      '/v1/worker/capabilities',
      {
        method: 'POST',
        body: JSON.stringify({ ...report, backendCapabilities }),
      },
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
      // Policy hints are optional and never trusted on type alone: a mistyped
      // field is dropped so the gate fails open (spec §5.4) rather than
      // vetoing on garbage.
      const model = typeof record.model === 'string' ? record.model : undefined;
      const estimatedVramMb =
        typeof record.estimatedVramMb === 'number' &&
        Number.isFinite(record.estimatedVramMb)
          ? record.estimatedVramMb
          : undefined;
      return {
        assignmentId: record.assignmentId,
        jobId: record.jobId,
        stageIndex: record.stageIndex,
        attempt: record.attempt,
        ...(model === undefined ? {} : { model }),
        ...(estimatedVramMb === undefined ? {} : { estimatedVramMb }),
      };
    });
  }

  /**
   * Reads this worker's contributor wallet (`GET /v1/worker/wallet`). The
   * route is read-only and never creates an account; the returned snapshot is
   * strictly validated so the sidecar never republishes garbage.
   */
  async getWallet(limit = 20): Promise<WalletSnapshot> {
    const result = await this.request<unknown>(
      `/v1/worker/wallet?limit=${limit}`,
      { method: 'GET' },
      { authenticated: true, allowRefresh: true },
    );
    return parseWalletSnapshot(result);
  }

  /**
   * One free worker-chat completion (`POST /v1/worker/chat/completions`,
   * worker-chat design). Authenticated with the in-memory worker session; the
   * reply is reduced to `{ output, remaining, limit }` for the sidecar proxy.
   *
   * The 180 s budget is this call's own: the shared 15 s default is far too
   * short for a scheduled inference job. There is deliberately no retry here:
   * a lost response may already have consumed one daily message, so replaying
   * it automatically would spend the allowance twice. The existing 401
   * refresh-and-retry path is fine because the server rejects the request
   * before consuming quota.
   */
  async chat(messages: WorkerChatMessage[]): Promise<WorkerChatResult> {
    const result = await this.request<unknown>(
      '/v1/worker/chat/completions',
      { method: 'POST', body: JSON.stringify({ messages }) },
      { authenticated: true, allowRefresh: true },
      CHAT_TIMEOUT_MS,
    );
    return parseWorkerChatResult(result);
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
        pipeline?: unknown;
        sampling?: unknown;
      }>(
        `/v1/worker/assignments/${encoded}/accept`,
        { method: 'POST', body: '{}' },
        { authenticated: true, allowRefresh: true },
      );
      if (
        typeof result?.assignmentId !== 'string' ||
        typeof result?.jobId !== 'string'
      ) {
        throw protocolError('malformed accept response');
      }
      const pipeline = parsePipelineBlock(result.pipeline);

      if (pipeline?.role === 'rpc') {
        // RPC rows carry no prompt by design; requiring one here would
        // fail-close a correct accept.
        return {
          outcome: 'ACCEPTED',
          assignmentId: result.assignmentId,
          jobId: result.jobId,
          pipeline,
        };
      }

      if (
        typeof result.prompt !== 'string' ||
        typeof result.maxTokens !== 'number'
      ) {
        throw protocolError('malformed accept response');
      }
      // Additive field: only set when the server sent it, so an older
      // server's accept shape stays byte-identical for existing consumers.
      // Absent => `parseSamplingBlock(undefined)` defaults at the loop.
      const sampling =
        result.sampling === undefined
          ? undefined
          : parseSamplingBlock(result.sampling);
      const base = {
        outcome: 'ACCEPTED' as const,
        assignmentId: result.assignmentId,
        jobId: result.jobId,
        prompt: result.prompt,
        maxTokens: result.maxTokens,
        ...(sampling === undefined ? {} : { sampling }),
      };
      return pipeline === undefined ? base : { ...base, pipeline };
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
    await this.rememberRefreshToken(result.refreshToken);
  }

  /**
   * Single place where a refresh token becomes "the one to use next time":
   * set it in memory, then hand it to the persistence hook. The enroll token
   * is deliberately never persisted.
   */
  private async rememberRefreshToken(refreshToken: string): Promise<void> {
    this.refreshToken = refreshToken;
    await this.onRefreshToken?.(refreshToken);
  }

  private async request<T>(
    pathname: string,
    init: RequestInit,
    options: RequestOptions,
    timeoutMs = this.requestTimeoutMs,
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
        { ...init, headers, signal: AbortSignal.timeout(timeoutMs) },
      );
    } catch (error) {
      throw new Error(`worker request failed: ${method} ${pathname}`, {
        cause: error,
      });
    }

    if (response.status === 401 && options.authenticated && options.allowRefresh) {
      await this.refreshSession();
      return this.request<T>(
        pathname,
        init,
        {
          authenticated: true,
          allowRefresh: false,
        },
        timeoutMs,
      );
    }

    if (!response.ok) {
      const failure = await readErrorBody(response);
      throw new WorkerHttpError(
        response.status,
        failure.code,
        `worker request failed: ${method} ${pathname} -> ${response.status} ${failure.code}`,
        failure.message,
      );
    }

    try {
      return (await response.json()) as T;
    } catch {
      throw protocolError(`${method} ${pathname} returned invalid JSON`);
    }
  }
}
