import {
  api,
  errorMessage,
  isGateRefusal,
  type ControlStatus,
  type StatusView,
} from './api';
import {
  buildDiagnosticsBundle,
  type DiagnosticsBundle,
} from './diagnostics';
import {
  DEFAULT_POLICY,
  normalizeControlPlaneUrl,
  normalizePolicy,
  policyToEnv,
  type Policy,
} from './policy';

/**
 * State shared by the four screens: the saved policy, the live status
 * snapshot, and the one place that talks to the core for start/stop. Screens
 * never call `invoke` directly; keeping the orchestration here means the
 * "save limits → restart the worker" sequence exists once.
 */

export type NoticeKind = 'info' | 'success' | 'warning' | 'error';

/** What happened after saving limits: worker started, stopped, or gate-refused. */
export type ApplyResult = 'started' | 'stopped' | 'not-started';

export interface StatusSnapshot {
  status: StatusView | null;
  control: ControlStatus | null;
  /** A status read failure (the app itself is still usable). */
  error: string | null;
}

export type StatusListener = (snapshot: StatusSnapshot) => void;

export const CONTROL_PLANE_STORAGE_KEY = 'easyai.worker.controlPlaneUrl';
export const APP_VERSION = '0.1.0';

export interface ControllerOptions {
  dataDir: string;
  initialPolicy: Policy | null;
  controlPlaneUrl: string;
  notify(kind: NoticeKind, message: string): void;
}

/** Friendly explanation for a spawn-gate refusal (the Rust `SpawnError`). */
export function gateNotice(error: unknown): string {
  const code =
    typeof error === 'object' && error !== null
      ? (error as { code?: unknown }).code
      : undefined;
  switch (code) {
    case 'POLICY_DISABLED':
      return 'The worker was not started because contribution is turned off in Limits.';
    case 'OUTSIDE_ACTIVE_HOURS':
      return 'The worker was not started because the current time is outside your active hours. Start it when the window opens.';
    case 'NOT_IDLE':
      return 'The worker was not started because this computer has not been idle for the time set in Limits.';
    default:
      return errorMessage(error);
  }
}

export interface Controller {
  readonly dataDir: string;
  readonly policy: Policy | null;
  readonly controlPlaneUrl: string;
  statusSnapshot(): StatusSnapshot;
  setControlPlaneUrl(url: string): void;
  notify(kind: NoticeKind, message: string): void;
  subscribe(listener: StatusListener): () => void;
  refreshStatus(): Promise<void>;
  reloadPolicy(): Promise<Policy | null>;
  /** Saves `policy.json` without stopping or starting the worker. */
  savePolicy(policy: Policy): Promise<void>;
  /** Saves `policy.json`, then stops or restarts the worker to match. */
  applyPolicy(policy: Policy): Promise<ApplyResult>;
  startWithEnv(extraEnv?: NodeJS.ProcessEnv): Promise<boolean>;
  stop(): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  /** Removes this computer from the network, then wipes local credentials. */
  revoke(): Promise<void>;
  buildDiagnostics(): Promise<DiagnosticsBundle>;
}

export class WorkerController implements Controller {
  readonly dataDir: string;
  private savedPolicy: Policy | null;
  private readonly notifyFn: (kind: NoticeKind, message: string) => void;
  private url: string;
  private status: StatusView | null = null;
  private control: ControlStatus | null = null;
  private statusError: string | null = null;
  private readonly listeners = new Set<StatusListener>();
  private polling = false;

  constructor(options: ControllerOptions) {
    this.dataDir = options.dataDir;
    this.savedPolicy = options.initialPolicy;
    this.url = normalizeControlPlaneUrl(options.controlPlaneUrl);
    this.notifyFn = options.notify;
  }

  get policy(): Policy | null {
    return this.savedPolicy;
  }

  get controlPlaneUrl(): string {
    return this.url;
  }

  statusSnapshot(): StatusSnapshot {
    return {
      status: this.status,
      control: this.control,
      error: this.statusError,
    };
  }

  setControlPlaneUrl(url: string): void {
    this.url = normalizeControlPlaneUrl(url);
    try {
      window.localStorage.setItem(CONTROL_PLANE_STORAGE_KEY, this.url);
    } catch {
      // Storage can be unavailable in hardened webviews; the value still
      // lives for this session.
    }
  }

  notify(kind: NoticeKind, message: string): void {
    this.notifyFn(kind, message);
  }

  subscribe(listener: StatusListener): () => void {
    this.listeners.add(listener);
    listener(this.statusSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private publish(): void {
    const snapshot = this.statusSnapshot();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  async refreshStatus(): Promise<void> {
    if (this.polling) {
      return;
    }
    this.polling = true;
    try {
      const [status, control] = await Promise.all([
        api.sidecarStatus(),
        api.coreStatus().catch(() => null),
      ]);
      this.status = status;
      this.control = control;
      this.statusError = null;
    } catch (error) {
      this.statusError = `Could not read the worker status: ${errorMessage(error)}`;
    } finally {
      this.polling = false;
      this.publish();
    }
  }

  async reloadPolicy(): Promise<Policy | null> {
    const loaded = await api.loadPolicy();
    this.savedPolicy = loaded === null ? null : normalizePolicy(loaded);
    this.publish();
    return this.savedPolicy;
  }

  async savePolicy(policy: Policy): Promise<void> {
    await api.savePolicy(policy);
    this.savedPolicy = policy;
    this.publish();
  }

  async applyPolicy(policy: Policy): Promise<ApplyResult> {
    await this.savePolicy(policy);

    if (!policy.enabled) {
      await this.stopWorker();
      this.notify('info', 'Contribution is off. Your limits were saved.');
      return 'stopped';
    }
    const started = await this.startWithEnv();
    if (started) {
      this.notify(
        'success',
        'Limits saved. The worker restarted with the new limits.',
      );
      return 'started';
    }
    return 'not-started';
  }

  /**
   * Spawns the sidecar from the saved policy plus the caller's extra env
   * (only the enroll screen adds `ENROLL_TOKEN`). Returns false when the
   * Rust spawn gate refused; that is a normal outcome, not an error.
   */
  async startWithEnv(extraEnv: NodeJS.ProcessEnv = {}): Promise<boolean> {
    const policy = this.savedPolicy ?? DEFAULT_POLICY;
    const env = {
      ...policyToEnv(policy, this.dataDir, this.url),
      ...extraEnv,
    };
    try {
      await api.spawnSidecar(env);
      await this.refreshStatus();
      return true;
    } catch (error) {
      if (isGateRefusal(error)) {
        this.notify('warning', gateNotice(error));
        await this.refreshStatus();
        return false;
      }
      throw error;
    }
  }

  private async stopWorker(): Promise<void> {
    await api.killSidecar();
    await this.refreshStatus();
  }

  async stop(): Promise<void> {
    await this.stopWorker();
    this.notify('info', 'Contribution stopped. This computer is no longer accepting work.');
  }

  async pause(): Promise<void> {
    await api.pauseSidecar();
    await this.refreshStatus();
    this.notify(
      'info',
      'Paused. The worker stopped and will wait until you resume.',
    );
  }

  async resume(): Promise<void> {
    try {
      await api.resumeSidecar();
      await this.refreshStatus();
      this.notify('success', 'Resumed. The worker is running again.');
    } catch (error) {
      if (isGateRefusal(error)) {
        this.notify('warning', gateNotice(error));
        await this.refreshStatus();
        return;
      }
      throw error;
    }
  }

  /**
   * In-app Revoke (parked follow-ups, Task 3). The core performs the
   * fail-safe order — server revoke, credential wipe, sidecar stop — so this
   * action never deletes anything locally itself. A rejection propagates to
   * the screen, which shows the error and leaves the credentials in place.
   */
  async revoke(): Promise<void> {
    await api.revokeWorker();
    await this.refreshStatus();
    this.notify(
      'success',
      'Revoked. This computer was removed from the EasyAI network. Downloaded models are still on this PC.',
    );
  }

  /**
   * Builds the support bundle: app/profile facts, the current worker log tail,
   * and the saved policy. Every string passes through the redaction layer.
   */
  async buildDiagnostics(): Promise<DiagnosticsBundle> {
    const [rawPolicy, control] = await Promise.all([
      api.loadPolicy().catch(() => null),
      api.coreStatus().catch(() => this.control),
    ]);

    let logTail = '';
    if (control?.logPath !== undefined) {
      try {
        logTail = await api.readLogTail(control.logPath, 64 * 1024);
      } catch (error) {
        logTail = `(the latest worker log could not be read: ${errorMessage(error)})`;
      }
    }

    const status = this.status;
    const profile: Record<string, unknown> = {
      app: 'EasyAI Worker',
      version: APP_VERSION,
      generatedAt: new Date().toISOString(),
      dataDir: this.dataDir,
      platform: navigator.userAgent,
      status:
        status === null
          ? null
          : {
              state: status.state,
              jobId: status.jobId ?? null,
              model: status.model ?? null,
              jobsCompleted: status.jobsCompleted,
              tokensProduced: status.tokensProduced,
              uptimeMs: status.uptimeMs,
              restarts: status.restarts,
            },
      supervisor:
        control === null
          ? null
          : {
              id: control.id,
              state: control.state,
              restarts: control.restarts,
              attempts: control.attempts,
              pid: control.pid ?? null,
            },
    };

    return buildDiagnosticsBundle({
      profile,
      logTail,
      policy: rawPolicy,
    });
  }
}
