import { homedir } from 'node:os';
import path from 'node:path';

/**
 * Worker runtime configuration (worker-execution plan, Task 4).
 *
 * Everything here is operator-supplied environment. Secrets (the enroll token)
 * are read once at startup and deliberately never logged.
 */

export type BackendKind = 'canned' | 'subprocess' | 'ollama' | 'llamacpp';

/**
 * What a worker process is for (pipeline-parallel plan, Task 4):
 * `single` runs whole models as today, `front` runs `llama-server` for a
 * pipeline job, `rpc` hosts layer shards via `ggml-rpc-server`.
 */
export type WorkerRole = 'single' | 'front' | 'rpc';

export interface WorkerConfig {
  /** Control-plane origin, e.g. `http://localhost:3000` (no trailing slash). */
  controlPlaneUrl: string;
  /**
   * Single-use enrollment token (`seed-enroll-*` outside production). Absent
   * on a token-less restart: `session.ts` then re-authenticates with the
   * refresh token persisted next to the device key (R-1).
   */
  enrollToken?: string;
  /**
   * Backup code for an existing worker/wallet. Used only when re-installing on
   * a new device; a normal restart resumes the saved refresh token instead.
   */
  recoveryCode?: string;
  /** JSON file holding this device's Ed25519 keypair. */
  deviceKeyPath: string;
  /**
   * `canned` (deterministic fixture), `subprocess` (real-model seam),
   * `ollama` (local Ollama), or `llamacpp` (pipeline front worker).
   */
  backend: BackendKind;
  /** Advertised scheduling role; defaults to `single`. */
  role: WorkerRole;
  /** Command the subprocess backend spawns; required for `subprocess`. */
  backendCmd?: string;
  /** Ollama origin; used only for `ollama` (defaults to http://localhost:11434). */
  ollamaHost?: string;
  /** Ollama model tag; required for `ollama` (e.g. `lfm3:latest`). */
  ollamaModel?: string;
  /**
   * Model keys this worker serves. Advertised as
   * `backendCapabilities.models`, which the scheduler's capability filter
   * treats fail-closed: an empty list makes the worker ineligible.
   */
  modelKeys?: string[];
  /**
   * Operator-declared VRAM budget in MiB. GPU telemetry is a later milestone,
   * so until then the heartbeat reports this declaration instead of a sample.
   */
  vramMb?: number;
  /** `llama-server` binary for the pipeline front role (`BACKEND=llamacpp`). */
  llamaServerBin?: string;
  /** `ggml-rpc-server` binary for the pipeline rpc role. */
  rpcServerBin?: string;
  /**
   * llama.cpp build tag, advertised so the control plane can refuse a
   * front/RPC build skew before a job starts.
   */
  llamacppBuild?: string;
  /** Directory holding `<sha256>.gguf` weights; front role only. */
  modelDir?: string;
  /** Port `ggml-rpc-server` binds (`RPC_LISTEN_PORT`, default 50052). */
  rpcPort?: number;
  /**
   * Operator-provided dial address (`host:port`) the front worker reaches this
   * RPC backend on; required for the rpc role and advertised in capabilities.
   */
  rpcAdvertiseAddr?: string;
}

export const DEFAULT_CONTROL_PLANE_URL = 'http://localhost:3000';
export const DEFAULT_DEVICE_KEY_PATH = path.join(
  homedir(),
  '.easyai',
  'device-key.json',
);
export const DEFAULT_RPC_LISTEN_PORT = 50_052;

const BACKENDS: readonly BackendKind[] = [
  'canned',
  'subprocess',
  'ollama',
  'llamacpp',
];
const ROLES: readonly WorkerRole[] = ['single', 'front', 'rpc'];

/** Reads a comma-separated model inventory, de-duplicated and trimmed. */
function readModelKeys(env: NodeJS.ProcessEnv): string[] {
  const raw = env.WORKER_MODELS?.trim();
  if (!raw) {
    return [];
  }
  const keys = raw
    .split(',')
    .map((key) => key.trim())
    .filter((key) => key.length > 0);
  return [...new Set(keys)];
}

function readVramMb(env: NodeJS.ProcessEnv): number {
  const raw = env.WORKER_VRAM_MB?.trim();
  if (!raw) {
    return 0;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error('WORKER_VRAM_MB must be a non-negative integer');
  }
  return value;
}

function readControlPlaneUrl(env: NodeJS.ProcessEnv): string {
  const raw = env.CONTROL_PLANE_URL?.trim() || DEFAULT_CONTROL_PLANE_URL;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('CONTROL_PLANE_URL must be an absolute http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('CONTROL_PLANE_URL must use http or https');
  }
  return raw.replace(/\/+$/, '');
}

function readRole(env: NodeJS.ProcessEnv): WorkerRole {
  const raw = env.WORKER_ROLE?.trim() || 'single';
  if (!ROLES.includes(raw as WorkerRole)) {
    throw new Error(`WORKER_ROLE must be one of: ${ROLES.join(', ')}`);
  }
  return raw as WorkerRole;
}

function readRpcPort(env: NodeJS.ProcessEnv): number {
  const raw = env.RPC_LISTEN_PORT?.trim();
  if (!raw) {
    return DEFAULT_RPC_LISTEN_PORT;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 65_535) {
    throw new Error('RPC_LISTEN_PORT must be a TCP port between 1 and 65535');
  }
  return value;
}

/**
 * The `backendCapabilities.backend` value the scheduler matches on. An rpc
 * worker's stage requires `backend: 'rpc'` regardless of its local backend
 * setting; every other role advertises its configured backend.
 */
export function advertisedBackend(
  config: Pick<WorkerConfig, 'role' | 'backend'>,
): string {
  return config.role === 'rpc' ? 'rpc' : config.backend;
}

/**
 * Loads and validates worker configuration.
 *
 * `ENROLL_TOKEN` is optional so a supervised sidecar can restart after the
 * operator token was discarded: `establishSession` (`session.ts`) uses it when
 * present and otherwise exchanges the persisted refresh token. A first run
 * with neither credential fails in `establishSession` with an actionable
 * message before any control-plane call.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const enrollToken = env.ENROLL_TOKEN?.trim() || undefined;
  const recoveryCode = env.RECOVERY_CODE?.trim() || undefined;

  const role = readRole(env);

  const backend = (env.BACKEND?.trim() || 'canned') as BackendKind;
  if (!BACKENDS.includes(backend)) {
    throw new Error(`BACKEND must be one of: ${BACKENDS.join(', ')}`);
  }

  const backendCmd = env.BACKEND_CMD?.trim() || undefined;
  if (backend === 'subprocess' && !backendCmd) {
    throw new Error('BACKEND_CMD is required when BACKEND=subprocess');
  }

  const ollamaModel = env.OLLAMA_MODEL?.trim() || undefined;
  if (backend === 'ollama' && !ollamaModel) {
    throw new Error('OLLAMA_MODEL is required when BACKEND=ollama');
  }
  const ollamaHost = env.OLLAMA_HOST?.trim() || undefined;

  // Pipeline role wiring. A front worker must know which binary to run and
  // where the hashed weights live; an rpc worker must advertise a dialable
  // address or the front could never reach it (fail closed at startup).
  const llamaServerBin = env.LLAMA_SERVER_BIN?.trim() || undefined;
  const modelDirRaw = env.MODEL_DIR?.trim() || undefined;
  if (backend === 'llamacpp' && !llamaServerBin) {
    throw new Error('LLAMA_SERVER_BIN is required when BACKEND=llamacpp');
  }
  if (backend === 'llamacpp' && !modelDirRaw) {
    throw new Error('MODEL_DIR is required when BACKEND=llamacpp');
  }
  const modelDir = modelDirRaw === undefined ? undefined : path.resolve(modelDirRaw);
  const rpcServerBin = env.GGML_RPC_SERVER_BIN?.trim() || undefined;
  const llamacppBuild = env.LLAMACPP_BUILD?.trim() || undefined;
  const rpcAdvertiseAddr = env.RPC_ADVERTISE_ADDR?.trim() || undefined;
  if (role === 'rpc' && !rpcAdvertiseAddr) {
    throw new Error('RPC_ADVERTISE_ADDR is required when WORKER_ROLE=rpc');
  }

  const deviceKeyPath = path.resolve(
    env.DEVICE_KEY_PATH?.trim() || DEFAULT_DEVICE_KEY_PATH,
  );

  return {
    controlPlaneUrl: readControlPlaneUrl(env),
    ...(enrollToken === undefined ? {} : { enrollToken }),
    ...(recoveryCode === undefined ? {} : { recoveryCode }),
    deviceKeyPath,
    backend,
    role,
    ...(backendCmd === undefined ? {} : { backendCmd }),
    ...(ollamaHost === undefined ? {} : { ollamaHost }),
    ...(ollamaModel === undefined ? {} : { ollamaModel }),
    ...(llamaServerBin === undefined ? {} : { llamaServerBin }),
    ...(rpcServerBin === undefined ? {} : { rpcServerBin }),
    ...(llamacppBuild === undefined ? {} : { llamacppBuild }),
    ...(modelDir === undefined ? {} : { modelDir }),
    rpcPort: readRpcPort(env),
    ...(rpcAdvertiseAddr === undefined ? {} : { rpcAdvertiseAddr }),
    modelKeys: readModelKeys(env),
    vramMb: readVramMb(env),
  };
}
