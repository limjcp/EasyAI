import { homedir } from 'node:os';
import path from 'node:path';

/**
 * Worker runtime configuration (worker-execution plan, Task 4).
 *
 * Everything here is operator-supplied environment. Secrets (the enroll token)
 * are read once at startup and deliberately never logged.
 */

export type BackendKind = 'canned' | 'subprocess' | 'ollama';

export interface WorkerConfig {
  /** Control-plane origin, e.g. `http://localhost:3000` (no trailing slash). */
  controlPlaneUrl: string;
  /** Single-use enrollment token (`seed-enroll-*` outside production). */
  enrollToken: string;
  /** JSON file holding this device's Ed25519 keypair. */
  deviceKeyPath: string;
  /** `canned` (deterministic fixture), `subprocess` (real-model seam), or `ollama` (local Ollama). */
  backend: BackendKind;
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
}

export const DEFAULT_CONTROL_PLANE_URL = 'http://localhost:3000';
export const DEFAULT_DEVICE_KEY_PATH = path.join(
  homedir(),
  '.easyai',
  'device-key.json',
);

const BACKENDS: readonly BackendKind[] = ['canned', 'subprocess', 'ollama'];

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

/**
 * Loads and validates worker configuration. `ENROLL_TOKEN` is required: a
 * worker that cannot enroll should fail before it starts a loop, not after.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const enrollToken = env.ENROLL_TOKEN?.trim();
  if (!enrollToken) {
    throw new Error('ENROLL_TOKEN is required');
  }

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

  const deviceKeyPath = path.resolve(
    env.DEVICE_KEY_PATH?.trim() || DEFAULT_DEVICE_KEY_PATH,
  );

  return {
    controlPlaneUrl: readControlPlaneUrl(env),
    enrollToken,
    deviceKeyPath,
    backend,
    ...(backendCmd === undefined ? {} : { backendCmd }),
    ...(ollamaHost === undefined ? {} : { ollamaHost }),
    ...(ollamaModel === undefined ? {} : { ollamaModel }),
    modelKeys: readModelKeys(env),
    vramMb: readVramMb(env),
  };
}
