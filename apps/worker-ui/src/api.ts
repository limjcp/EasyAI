import { invoke } from '@tauri-apps/api/core';
import type { DataDirStatus } from './migration';
import type { Policy } from './policy';

/**
 * Typed wrappers for the frozen Task 4 core commands. Everything the screens
 * know about Tauri lives here so the pure modules (policy, diagnostics) stay
 * testable without a window.
 */

/** One credit-ledger entry in the contributor wallet view. */
export interface WalletEvent {
  id: string;
  kind: 'job_reward' | 'uptime_bonus';
  amountUnits: number;
  jobId?: string;
  modelKey?: string;
  createdAt: string;
}

/**
 * Read-only contributor wallet snapshot forwarded from the sidecar. Internal
 * credits only: non-spendable and beta by definition.
 */
export interface WalletSnapshot {
  currency: 'credits';
  spendable: false;
  beta: true;
  balanceUnits: number;
  todayEarnedUnits: number;
  lifetimeEarnedUnits: number;
  recent: WalletEvent[];
}

export interface StatusView {
  /** `DOWN`, `STARTING`, `PAUSED`, `ERROR`, or a Task 3 sidecar state. */
  state: string;
  jobId?: string;
  model?: string;
  jobsCompleted: number;
  tokensProduced: number;
  uptimeMs: number;
  restarts: number;
  lastError?: string;
  /** Present only when the live sidecar reported a wallet. */
  wallet?: WalletSnapshot;
}

/** Progress from the one-click Ollama + LFM3 setup. */
export interface SetupStatus {
  running: boolean;
  phase:
    | 'checking'
    | 'required'
    | 'downloading'
    | 'verifying'
    | 'installing'
    | 'starting'
    | 'pulling'
    | 'ready'
    | 'error';
  message: string;
  downloadedBytes: number | null;
  totalBytes: number | null;
  error: string | null;
  ollamaInstalled: boolean;
  ollamaRunning: boolean;
  modelInstalled: boolean;
  ready: boolean;
  ollamaPath: string | null;
}

export interface ControlStatus {
  id: string;
  state: string;
  restarts: number;
  attempts: number;
  pid?: number;
  lastError?: string;
  logPath?: string;
}

/** Outcome of stopping the worker for an install. */
export interface UpdatePrepareResult {
  /** Whether a worker was running and should auto-resume after restart. */
  wasRunning: boolean;
}

/** Serialized Rust `CoreError` (`{ code, message }`). */
export interface CoreErrorShape {
  code?: string;
  message?: string;
}

/** One turn of the in-memory Chat transcript (worker-chat design, Task 2). */
export interface WorkerChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

/** A free worker-chat completion plus today's remaining allowance. */
export interface WorkerChatResult {
  output: string;
  remaining: number;
  limit: number;
}

/** Human sentence for an invoke rejection (string, `CoreError`, or Error). */
export function errorMessage(error: unknown): string {
  if (typeof error === 'string' && error.trim().length > 0) {
    return error;
  }
  if (typeof error === 'object' && error !== null) {
    const shape = error as CoreErrorShape & { message?: unknown };
    if (typeof shape.message === 'string' && shape.message.trim().length > 0) {
      return shape.message;
    }
  }
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return 'Something went wrong. Try again, or restart KONX Worker.';
}

/** Stable codes the Rust spawn gate returns instead of a crash. */
const GATE_CODES = new Set([
  'POLICY_DISABLED',
  'OUTSIDE_ACTIVE_HOURS',
  'NOT_IDLE',
  'POLICY_INVALID',
]);

export function isGateRefusal(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const code = (error as CoreErrorShape).code;
  return typeof code === 'string' && GATE_CODES.has(code);
}

export function toEnvRecord(
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  const record: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') {
      record[key] = value;
    }
  }
  return record;
}

export const api = {
  dataDir(): Promise<string> {
    return invoke<string>('dataDir');
  },
  /**
   * Resolved data directory plus the legacy EasyAI fallback state. A failure
   * here must not fail boot; callers keep the `dataDir()` path.
   */
  dataDirStatus(): Promise<DataDirStatus> {
    return invoke<DataDirStatus>('dataDirStatus');
  },
  /** Saved wallet recovery code, or null before this install has enrolled. */
  readRecoveryCode(): Promise<string | null> {
    return invoke<string | null>('readRecoveryCode');
  },
  loadPolicy(): Promise<Policy | null> {
    return invoke<Policy | null>('loadPolicy');
  },
  savePolicy(policy: Policy): Promise<string> {
    return invoke<string>('savePolicy', { policy });
  },
  spawnSidecar(env: NodeJS.ProcessEnv): Promise<string> {
    return invoke<string>('spawnSidecar', { env: toEnvRecord(env) });
  },
  killSidecar(handle?: string, graceMs?: number): Promise<void> {
    return invoke<void>('killSidecar', { handle, graceMs });
  },
  sidecarStatus(handle?: string): Promise<StatusView> {
    return invoke<StatusView>('sidecarStatus', { handle });
  },
  pauseSidecar(handle?: string, graceMs?: number): Promise<void> {
    return invoke<void>('pauseSidecar', { handle, graceMs });
  },
  resumeSidecar(handle?: string): Promise<void> {
    return invoke<void>('resumeSidecar', { handle });
  },
  /**
   * Server-revoke first, credential wipe second, sidecar stop last. The core
   * owns that order; a rejection means the worker was not half-revoked.
   */
  revokeWorker(handle?: string, graceMs?: number): Promise<void> {
    return invoke<void>('revokeWorker', { handle, graceMs });
  },
  /**
   * Asks the KONX server (through the native core, so the WebView never
   * shows a CORS error) for a one-time enrollment token. The returned token
   * is held in memory only for the one enroll spawn and is never persisted,
   * displayed, or logged by this layer.
   */
  requestEnrollToken(controlPlaneUrl: string): Promise<string> {
    return invoke<string>('requestEnrollToken', { controlPlaneUrl });
  },
  /**
   * One free worker-chat completion through the active worker. The sidecar
   * holds the session; a rejection is `CoreError { code, message }` (for
   * example `NO_SESSION`, `WORKER_CHAT_LIMIT_REACHED`, `NO_CAPACITY`).
   */
  workerChat(messages: WorkerChatMessage[]): Promise<WorkerChatResult> {
    return invoke<WorkerChatResult>('workerChat', { messages });
  },
  coreStatus(handle?: string): Promise<ControlStatus | null> {
    return invoke<ControlStatus | null>('coreStatus', { handle });
  },
  checkWorkerSetup(): Promise<SetupStatus> {
    return invoke<SetupStatus>('checkWorkerSetup');
  },
  startWorkerSetup(): Promise<void> {
    return invoke<void>('startWorkerSetup');
  },
  workerSetupStatus(): Promise<SetupStatus> {
    return invoke<SetupStatus>('workerSetupStatus');
  },
  cancelWorkerSetup(): Promise<void> {
    return invoke<void>('cancelWorkerSetup');
  },
  /** Reads a tail of a log file inside `<data dir>/logs` (Rust-path guarded). */
  readLogTail(path: string, maxBytes?: number): Promise<string> {
    return invoke<string>('readLogTail', { path, maxBytes });
  },
  /**
   * Stops the worker and records whether it should auto-resume, immediately
   * before the updater installs. Rejects with `UPDATE_BUSY` while a job is
   * reserved/loading/executing; `UPDATE_MARKER` if the resume marker cannot be
   * persisted.
   */
  prepareForUpdate(): Promise<UpdatePrepareResult> {
    return invoke<UpdatePrepareResult>('prepareForUpdate');
  },
  /** Reads and clears the post-update auto-resume marker (true = resume). */
  takeUpdateResumeMarker(): Promise<boolean> {
    return invoke<boolean>('takeUpdateResumeMarker');
  },
};
