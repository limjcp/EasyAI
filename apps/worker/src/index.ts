import { arch, platform, release } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CannedBackend,
  DEFAULT_OLLAMA_HOST,
  DEFAULT_SAMPLING,
  LlamacppBackend,
  OllamaBackend,
  RpcBackendHost,
  SubprocessBackend,
  isAbortError,
  type InferenceBackend,
  type SamplingOptions,
  type TokenChunk,
} from './backend.js';
import {
  PROTOCOL_VERSION,
  TOKEN_BATCH_MAX,
  WorkerClient,
  isFrontAssignment,
  isRpcAssignment,
  type AcceptResult,
  type AcceptedFrontAssignment,
  type AcceptedRpcAssignment,
  type AssignmentSummary,
  type CapabilitiesReport,
  type HardwareSample,
} from './client.js';
import {
  DEFAULT_RPC_LISTEN_PORT,
  advertisedBackend,
  loadConfig,
  type WorkerConfig,
} from './config.js';
import {
  SIDECAR_CONTROL_ENV,
  installStdinControl,
} from './control.js';
import { assertOllamaReachable } from './preflight.js';
import {
  collectBaseProfile,
  collectProfile,
  type HardwareProfile,
  type ProfileDeps,
} from './profile.js';
import { establishSession, refreshTokenWriter } from './session.js';
import {
  isAssignmentWithinPolicy,
  startStatusServer,
  type SidecarState,
  type SidecarStatus,
  type WalletSnapshot,
} from './status.js';

/**
 * Worker main loop (worker-execution plan, Task 4; pipeline roles added by the
 * pipeline-parallel plan, Task 4).
 *
 * Lifecycle: register → report capabilities → heartbeat every 10 s (against
 * the server's 30 s TTL) → poll → accept → generate → post tokens in batches of
 * at most 128 → complete. A non-ACCEPTED accept is answered with `/reject` so
 * the scheduler can replan; generation failures reject for the same reason.
 *
 * Pipeline assignments branch on the accept block's `pipeline.role`:
 * - `front` spawns `llama-server` (GGUF verified before spawn) and reuses the
 *   existing token batch/post/complete path;
 * - `rpc` spawns `ggml-rpc-server`, waits for TCP readiness, then hosts until
 *   the server marks the row terminal. RPC rows never call `/tokens` or
 *   `/complete` (the server owns their completion) and never see a prompt.
 *
 * Privacy: prompt text is passed to the backend and never logged (only its
 * length); token text is kept in memory, posted in order, and never logged.
 */

export {
  CANNED_TOKENS,
  CannedBackend,
  DEFAULT_OLLAMA_HOST,
  DEFAULT_RPC_LISTEN_PORT,
  LLAMACPP_MAX_GPU_LAYERS,
  LLAMACPP_START_WAIT_MS,
  LlamacppBackend,
  OllamaBackend,
  RPC_SPAWN_WAIT_MS,
  RpcBackendHost,
  SubprocessBackend,
  isAbortError,
  verifyGgufModel,
  type GenerateOptions,
  type GgufVerifyOptions,
  type InferenceBackend,
  type LlamacppBackendOptions,
  type OllamaBackendOptions,
  type RpcBackendHostOptions,
  type SamplingOptions,
  type TokenChunk,
  type TokenSink,
} from './backend.js';
export {
  DEFAULT_CONTROL_PLANE_URL,
  DEFAULT_DEVICE_KEY_PATH,
  advertisedBackend,
  loadConfig,
  type BackendKind,
  type WorkerConfig,
  type WorkerRole,
} from './config.js';
export {
  SIDECAR_CONTROL_ENV,
  SHUTDOWN_LINE,
  installStdinControl,
} from './control.js';
export {
  PrerequisiteError,
  assertOllamaReachable,
  ollamaPrerequisiteMessage,
} from './preflight.js';
export {
  REFRESH_TOKEN_FILE_NAME,
  establishSession,
  readStoredRefreshToken,
  refreshTokenPath,
  refreshTokenWriter,
  writeStoredRefreshToken,
  type SessionBootstrapOptions,
  type SessionBootstrapResult,
} from './session.js';
export {
  collectProfile,
  type GpuProfile,
  type HardwareProfile,
  type ProfileDeps,
  type ProfileOs,
} from './profile.js';
export {
  type AcceptedAssignment,
  type AcceptedFrontAssignment,
  type AcceptedRpcAssignment,
  type PipelineFrontInfo,
  type PipelineInfo,
  type PipelineRpcInfo,
  type PipelineRpcPeer,
} from './client.js';

const MIB = 1024 * 1024;

/** Heartbeat cadence; one third of the server's 30 s heartbeat TTL. */
export const HEARTBEAT_INTERVAL_MS = 10_000;
/** Idle poll cadence. */
export const POLL_INTERVAL_MS = 1_000;
/**
 * Minimum spacing between asynchronous GPU-probe refreshes. Heartbeats read
 * the cached profile, so a wedged `nvidia-smi` is probed at most this often.
 */
export const HARDWARE_REFRESH_MS = 30_000;

export interface WorkerLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string, error?: unknown): void;
}

/** The slice of `WorkerClient` the loop depends on; stubs implement this. */
export interface WorkerLoopClient {
  register(): Promise<{ workerId: string }>;
  reportCapabilities(report: CapabilitiesReport): Promise<unknown>;
  heartbeat(sample: HardwareSample): Promise<unknown>;
  pollAssignments(): Promise<AssignmentSummary[]>;
  accept(assignmentId: string): Promise<AcceptResult>;
  reject(assignmentId: string, reason: string): Promise<unknown>;
  postTokens(assignmentId: string, chunks: TokenChunk[]): Promise<unknown>;
  complete(assignmentId: string): Promise<unknown>;
  getWallet(limit?: number): Promise<WalletSnapshot>;
}

/** A front backend owns a child process that must be torn down per job. */
export interface FrontPipelineBackend extends InferenceBackend {
  /** Verify weights, spawn `llama-server`, wait for health. */
  start(): Promise<void>;
  /** Kill the child (idempotent). */
  stop(): Promise<void>;
}

/** An RPC backend host: spawn `ggml-rpc-server`, wait for TCP readiness. */
export interface RpcPipelineHost {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface RunWorkerOptions {
  /** Stops the loop after in-flight posts finish. Installed for signals by default. */
  signal?: AbortSignal;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  /**
   * Cached GPU-probe refresh interval. Heartbeats reuse the last sample for
   * this long before a new probe is started in the background.
   */
  hardwareRefreshMs?: number;
  /** Probe seams (`execSmi`, `execFileImpl`, timeout, `os`, `runtime`). */
  profileDeps?: ProfileDeps;
  logger?: WorkerLogger;
  /**
   * Builds the front worker's backend for a pipeline accept. Tests inject a
   * stub; production builds `LlamacppBackend` from the accept block.
   */
  createFrontBackend?: (
    accepted: AcceptedFrontAssignment,
  ) => FrontPipelineBackend;
  /**
   * Builds the RPC layer host. It is created and started at role startup and
   * again before any later accept, so capabilities are only reported while the
   * listener is up (Task 2 invariant: RPC ACCEPTED ⟹ backend listening).
   * Tests inject a stub; production builds `RpcBackendHost` from
   * `GGML_RPC_SERVER_BIN`/`RPC_LISTEN_PORT`.
   */
  createRpcHost?: () => RpcPipelineHost;
  /**
   * Local status sink (native worker app, Task 3). `main` passes the loopback
   * sidecar status server; tests inject a recorder. Absent means no-op.
   */
  status?: { report(status: SidecarStatus): void };
  /**
   * Listens on stdin for the desktop core's `shutdown` line (Task 4). Off by
   * default so a CLI run is unaffected; `main` enables it when the core sets
   * `SIDECAR_CONTROL_STDIN=1`.
   */
  controlStdin?: boolean;
  /**
   * Establishes the control-plane session before the first poll (R-1).
   * `main` passes `establishSession`, which enrolls when `ENROLL_TOKEN` is
   * present and otherwise exchanges the persisted refresh token. Tests and
   * callers that already have a client simply omit it and get
   * `client.register()` as before.
   */
  bootstrapSession?: () => Promise<{ workerId?: string }>;
}

const defaultLogger: WorkerLogger = {
  info: (message) => console.info(message),
  warn: (message) => console.warn(message),
  error: (message, error) => console.error(message, error),
};

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

/**
 * Best-effort model label for `GET /status`. A single-model worker knows its
 * model from config; a multi-model worker does not (the poll view does not
 * carry the model key yet), so the field stays absent rather than guessing.
 */
function statusModel(config: WorkerConfig): string | undefined {
  if (config.ollamaModel !== undefined) {
    return config.ollamaModel;
  }
  const keys = config.modelKeys ?? [];
  return keys.length === 1 ? keys[0] : undefined;
}

/**
 * Builds a heartbeat sample from an already-collected profile. Synchronous so
 * the heartbeat loop can read its cache without ever awaiting a probe. RAM is
 * the profile's free memory; VRAM is the GPU's free memory when `nvidia-smi`
 * answered, else the operator-declared budget (`0` makes high-VRAM plans
 * ineligible). Utilization and temperature have no portable source this slice
 * and stay at 0.
 */
function hardwareSampleFrom(
  config: Pick<WorkerConfig, 'vramMb'>,
  profile: HardwareProfile,
): HardwareSample {
  return {
    availableRamMb: profile.ram.freeMiB,
    availableVramMb:
      'unknown' in profile.gpu
        ? config.vramMb ?? 0
        : profile.gpu.freeVramMiB,
    gpuUtilization: 0,
    temperatureC: 0,
  };
}

/**
 * One-shot heartbeat sample. Collects a fresh profile first; the poll loop
 * uses `hardwareSampleFrom` with its cached profile instead so it never waits.
 */
export async function sampleHardware(
  config: Pick<WorkerConfig, 'vramMb'> = {},
): Promise<HardwareSample> {
  return hardwareSampleFrom(config, await collectProfile());
}

function capabilitiesFrom(
  config: WorkerConfig,
  profile: HardwareProfile,
): CapabilitiesReport {
  const memory = process.memoryUsage();
  const vramMb = config.vramMb ?? 0;
  return {
    cpuJson: {
      vendor: profile.cpu.vendor,
      model: profile.cpu.model,
      cores: profile.cpu.logicalCores,
      arch: arch(),
      platform: platform(),
      release: release(),
    },
    gpuJson:
      'unknown' in profile.gpu
        ? { telemetry: 'unavailable', vramAvailableMb: vramMb }
        : {
            telemetry: 'available',
            vendor: profile.gpu.vendor,
            model: profile.gpu.model,
            driver: profile.gpu.driver,
            vramTotalMb: profile.gpu.totalVramMiB,
            vramAvailableMb: profile.gpu.freeVramMiB,
          },
    ramTotalMb: profile.ram.totalMiB,
    ramAvailableMb: profile.ram.freeMiB,
    backendCapabilities: {
      // The scheduler's capability filter is fail-closed on the model
      // inventory (scheduler/eligibility.ts `matchesCapabilities`).
      models: config.modelKeys ?? [],
      backend: advertisedBackend(config),
      role: config.role,
      ...(config.llamacppBuild === undefined
        ? {}
        : { llamacppBuild: config.llamacppBuild }),
      ...(config.rpcAdvertiseAddr === undefined
        ? {}
        : { rpcListenAddr: config.rpcAdvertiseAddr }),
      protocolVersion: PROTOCOL_VERSION,
      maxTokensPerBatch: TOKEN_BATCH_MAX,
      processRssMb: Math.max(0, Math.round(memory.rss / MIB)),
    },
  };
}

/**
 * Capability report for enrollment. Awaits the hardware probe unless the
 * caller already has a profile (startup passes the degraded cache snapshot so
 * it never waits for `nvidia-smi`).
 */
export async function sampleCapabilities(
  config: WorkerConfig,
  profile?: HardwareProfile,
): Promise<CapabilitiesReport> {
  return capabilitiesFrom(config, profile ?? (await collectProfile()));
}

/**
 * Cached hardware view shared by capability reporting and heartbeats.
 *
 * `current()` is synchronous and never touches a subprocess. `refresh()`
 * starts an asynchronous probe at most once per `refreshMs`; while a probe is
 * in flight, or if it fails, the previous profile stays in place. A worker
 * with a wedged `nvidia-smi` therefore keeps heartbeating with a degraded GPU
 * (operator VRAM budget) instead of stalling the event loop.
 */
class HardwareProfileCache {
  readonly #deps: ProfileDeps;
  readonly #refreshMs: number;
  readonly #logger: WorkerLogger;
  readonly #onProfile: ((profile: HardwareProfile) => void) | undefined;
  #profile: HardwareProfile;
  #refreshedAt: number | null = null;
  #refreshing: Promise<void> | null = null;
  #gpuState: 'unknown' | 'available' | 'unavailable' = 'unknown';

  constructor(
    deps: ProfileDeps,
    refreshMs: number,
    logger: WorkerLogger,
    onProfile?: (profile: HardwareProfile) => void,
  ) {
    this.#deps = deps;
    this.#refreshMs = refreshMs;
    this.#logger = logger;
    this.#onProfile = onProfile;
    // CPU/RAM/OS are free and synchronous; only the GPU waits on a child.
    this.#profile = { ...collectBaseProfile(deps), gpu: { unknown: true } };
  }

  /** The last profile. Never probes, so heartbeat stays non-blocking. */
  current(): HardwareProfile {
    return this.#profile;
  }

  /**
   * Kicks one probe when the refresh window allows it. Deliberately returns
   * `void`: callers (heartbeat) must not await the child process.
   */
  refresh(): void {
    if (this.#refreshing !== null) {
      return;
    }
    const now = Date.now();
    if (
      this.#refreshedAt !== null &&
      now - this.#refreshedAt < this.#refreshMs
    ) {
      return;
    }
    this.#refreshedAt = now;
    this.#refreshing = collectProfile(this.#deps)
      .then((profile) => {
        this.#profile = profile;
        this.#noteGpuTelemetry(profile);
        // Notify on every completed probe, not only on a GPU transition, so a
        // resolved-GPU report that failed can be retried by the next probe.
        this.#onProfile?.(profile);
      })
      .catch(() => {
        // `collectProfile` never rejects; keep the last sample if it ever does.
      })
      .finally(() => {
        this.#refreshing = null;
      });
  }

  /** Warns once per transition into degraded GPU telemetry, not per sample. */
  #noteGpuTelemetry(profile: HardwareProfile): void {
    const state = 'unknown' in profile.gpu ? 'unavailable' : 'available';
    if (state === this.#gpuState) {
      return;
    }
    this.#gpuState = state;
    if (state === 'unavailable') {
      this.#logger.warn(
        '[worker] GPU telemetry unavailable; using the cached hardware sample',
      );
    }
  }
}

/**
 * `BACKEND=llamacpp` has no process-wide backend: the front backend is built
 * per assignment from the accept block (GGUF hash + RPC peers). A single
 * (non-pipeline) assignment on such a worker must fail closed rather than run
 * the canned fixture.
 */
class UnavailableSingleBackend implements InferenceBackend {
  async generate(): Promise<void> {
    throw new Error('llama.cpp backend requires a pipeline front assignment');
  }
}

export function createBackend(config: WorkerConfig): InferenceBackend {
  if (config.backend === 'subprocess') {
    if (!config.backendCmd) {
      throw new Error('BACKEND_CMD is required when BACKEND=subprocess');
    }
    return new SubprocessBackend(config.backendCmd);
  }
  if (config.backend === 'ollama') {
    if (!config.ollamaModel) {
      throw new Error('OLLAMA_MODEL is required when BACKEND=ollama');
    }
    return new OllamaBackend({
      host: config.ollamaHost ?? DEFAULT_OLLAMA_HOST,
      model: config.ollamaModel,
    });
  }
  if (config.backend === 'llamacpp') {
    return new UnavailableSingleBackend();
  }
  return new CannedBackend();
}

/** The front worker's llama-server backend, built per pipeline assignment. */
function createFrontBackend(
  config: WorkerConfig,
  accepted: AcceptedFrontAssignment,
): FrontPipelineBackend {
  if (!config.llamaServerBin) {
    throw new Error('LLAMA_SERVER_BIN is required for pipeline front jobs');
  }
  if (!config.modelDir) {
    throw new Error('MODEL_DIR is required for pipeline front jobs');
  }
  return new LlamacppBackend({
    serverBin: config.llamaServerBin,
    modelDir: config.modelDir,
    ggufSha256: accepted.pipeline.ggufSha256,
    rpcPeers: accepted.pipeline.rpcPeers.map((peer) => peer.address),
  });
}

/** The rpc worker's layer host; no GGUF, no prompt, just a TCP listener. */
function createRpcHost(config: WorkerConfig): RpcPipelineHost {
  if (!config.rpcServerBin) {
    throw new Error('GGML_RPC_SERVER_BIN is required for rpc pipeline jobs');
  }
  return new RpcBackendHost({
    serverBin: config.rpcServerBin,
    port: config.rpcPort ?? DEFAULT_RPC_LISTEN_PORT,
  });
}

/** Resolves early when `signal` aborts. */
async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

function installSignalHandlers(
  controller: AbortController,
  logger: WorkerLogger,
): () => void {
  const onSignal = (signal: NodeJS.Signals): void => {
    if (controller.signal.aborted) {
      // Second signal: stop waiting for in-flight work.
      process.exit(130);
    }
    logger.info(`[worker] received ${signal}; finishing in-flight work`);
    controller.abort();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  return () => {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  };
}

/**
 * Runs the worker until `options.signal` aborts (by default, until SIGINT or
 * SIGTERM). Tokens already posted on an aborted generation stay posted; the
 * loop does not retry them.
 */
export async function runWorker(
  config: WorkerConfig,
  backend: InferenceBackend = new CannedBackend(),
  client: WorkerLoopClient = new WorkerClient(config),
  options: RunWorkerOptions = {},
): Promise<void> {
  const logger = options.logger ?? defaultLogger;
  const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  const heartbeatIntervalMs =
    options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;

  const ownController = options.signal ? null : new AbortController();
  const stopSignal = options.signal ?? ownController!.signal;
  const detachSignals = ownController
    ? installSignalHandlers(ownController, logger)
    : () => {};
  // Desktop-core pause/kill (Task 4): a stdin line aborts the same way a
  // signal does, after in-flight token posts settle. Only meaningful when this
  // loop owns its controller (a caller-supplied signal cannot be aborted here).
  const detachControl =
    options.controlStdin === true && ownController !== null
      ? installStdinControl(ownController, logger)
      : () => {};

  // The startup report carries the degraded cache snapshot (GPU unknown), so
  // its `vramAvailableMb` is 0 unless the operator set `WORKER_VRAM_MB`. That
  // profile leaves a GPU worker ineligible in the scheduler, so a report with
  // real telemetry must eventually land. Both probe resolution and every
  // heartbeat tick attempt it until the server confirms one; a failed POST
  // leaves the flag unset.
  let capabilitiesConfirmed = false;
  let capabilityReportInFlight = false;
  // Replaced below in the loop body, before the first `hardware.refresh()`.
  let reportResolvedCapabilities: () => void = () => {};

  const hardware = new HardwareProfileCache(
    options.profileDeps ?? {},
    options.hardwareRefreshMs ?? HARDWARE_REFRESH_MS,
    logger,
    () => {
      reportResolvedCapabilities();
    },
  );

  // Sidecar status (native worker app, Task 3). The loop owns the counters and
  // the IDLE/EXECUTING transition; every change is pushed to the status server
  // so the desktop core can poll a snapshot instead of re-deriving loop state.
  const startedAt = Date.now();
  let sidecarState: SidecarState = 'IDLE';
  let activeJobId: string | undefined;
  let activeModel: string | undefined;
  let jobsCompleted = 0;
  let tokensProduced = 0;
  // Last successfully fetched contributor wallet. Kept only in memory; a
  // failed refresh leaves the previous snapshot in place.
  let wallet: WalletSnapshot | undefined;
  let walletTimer: NodeJS.Timeout | undefined;

  const publishStatus = (): void => {
    if (options.status === undefined) {
      return;
    }
    options.status.report({
      state: sidecarState,
      ...(activeJobId === undefined ? {} : { jobId: activeJobId }),
      ...(activeModel === undefined ? {} : { model: activeModel }),
      jobsCompleted,
      tokensProduced,
      uptimeMs: Date.now() - startedAt,
      ...(wallet === undefined ? {} : { wallet }),
    });
  };

  /**
   * Refreshes the sidecar's wallet view. Credits are informational only, so a
   * failed refresh keeps the last snapshot, logs one line, and never touches
   * the heartbeat, job flow, or shutdown path.
   */
  const refreshWallet = async (): Promise<void> => {
    try {
      wallet = await client.getWallet(20);
      publishStatus();
    } catch (error) {
      logger.warn(`[worker] wallet refresh failed: ${describeError(error)}`);
    }
  };

  const beginExecution = (jobId: string): void => {
    sidecarState = 'EXECUTING';
    activeJobId = jobId;
    activeModel = statusModel(config);
    publishStatus();
  };

  const endExecution = (): void => {
    sidecarState = 'IDLE';
    activeJobId = undefined;
    activeModel = undefined;
    publishStatus();
  };

  publishStatus();

  try {
    const registered =
      options.bootstrapSession !== undefined
        ? await options.bootstrapSession()
        : await client.register();
    if (registered.workerId === undefined) {
      logger.info('[worker] resumed the saved device session');
    } else {
      logger.info(`[worker] registered ${registered.workerId}`);
    }

    // Wallet sync is fire-and-forget: the loop must never wait on it.
    void refreshWallet();

    /**
     * RPC role lifecycle (Task 5 review fix A).
     *
     * The control plane's front rendezvous treats an ACCEPTED rpc row as proof
     * that the backend is listening. The worker therefore starts
     * `ggml-rpc-server` before its first accept, and again before any accept
     * after a previous job's teardown. Capabilities are reported only once the
     * listener is up, so the advertised `rpcListenAddr` is true from the first
     * moment the scheduler can see this worker.
     */
    const rpcRole = config.role === 'rpc';
    let rpcHost: RpcPipelineHost | null = null;
    let rpcHostListening = false;

    const ensureRpcHost = async (): Promise<void> => {
      if (!rpcRole) {
        return;
      }
      if (rpcHost === null) {
        rpcHost = options.createRpcHost?.() ?? createRpcHost(config);
      }
      if (!rpcHostListening) {
        await rpcHost.start();
        rpcHostListening = true;
      }
    };

    const stopRpcHost = async (): Promise<void> => {
      if (rpcHost === null || !rpcHostListening) {
        return;
      }
      // Clear the flag first: a failed stop still means this host must not be
      // trusted for a later accept until it is started again.
      rpcHostListening = false;
      await rpcHost.stop();
    };

    if (rpcRole) {
      try {
        await ensureRpcHost();
        logger.info('[worker] rpc backend listening before first accept');
      } catch (error) {
        // Fail closed: never advertise or accept rpc work without a listener.
        logger.error(
          `[worker] rpc backend failed to start: ${describeError(error)}`,
        );
        throw error;
      }
    }

    /**
     * Posts capabilities from a profile that carries real GPU telemetry.
     * Called when a probe resolves and from every heartbeat tick; the flag is
     * set only after a POST resolves, so a 5xx, network blip, or auth-refresh
     * race is retried instead of latching the degraded profile forever.
     * Fire-and-forget: a slow POST must never stall the heartbeat.
     */
    reportResolvedCapabilities = (): void => {
      if (
        capabilitiesConfirmed ||
        capabilityReportInFlight ||
        stopSignal.aborted
      ) {
        return;
      }
      const profile = hardware.current();
      if ('unknown' in profile.gpu) {
        return;
      }
      capabilityReportInFlight = true;
      void client
        .reportCapabilities(capabilitiesFrom(config, profile))
        .then(() => {
          capabilitiesConfirmed = true;
          logger.info('[worker] capabilities confirmed with GPU telemetry');
        })
        .catch((error: unknown) => {
          logger.warn(
            `[worker] capability re-report failed: ${describeError(error)}`,
          );
        })
        .finally(() => {
          capabilityReportInFlight = false;
        });
    };

    // Startup must not wait for the GPU: capabilities go out immediately with
    // a degraded/unknown GPU entry, then the probe runs in the background and
    // reports again when it resolves.
    await client.reportCapabilities(
      await sampleCapabilities(config, hardware.current()),
    );
    logger.info('[worker] capabilities reported');
    hardware.refresh();

    let heartbeatInFlight = false;
    const heartbeat = async (): Promise<void> => {
      if (heartbeatInFlight || stopSignal.aborted) {
        return;
      }
      heartbeatInFlight = true;
      try {
        // Cache-only sample: `refresh()` may start a probe but is never
        // awaited, so a wedged `nvidia-smi` cannot delay the heartbeat or the
        // poll loop (Task 2).
        hardware.refresh();
        reportResolvedCapabilities();
        await client.heartbeat(
          hardwareSampleFrom(config, hardware.current()),
        );
      } catch (error) {
        logger.warn(`[worker] heartbeat failed: ${describeError(error)}`);
      } finally {
        heartbeatInFlight = false;
      }
    };
    const heartbeatTimer = setInterval(() => {
      void heartbeat();
    }, heartbeatIntervalMs);
    heartbeatTimer.unref();

    // Wallet refresh cadence (30 s). Started here, after the session exists,
    // and unref'd so it never holds the process open; the shutdown `finally`
    // clears it alongside the heartbeat timer.
    walletTimer = setInterval(() => {
      void refreshWallet();
    }, 30_000);
    walletTimer.unref();

    // Fire-and-forget: a heartbeat failure is logged inside `heartbeat` and
    // must never gate the first `pollAssignments` call.
    void heartbeat();

    /**
     * The existing single-worker machinery, unchanged: generate → post batches
     * of at most 128 → complete. Front pipeline jobs reuse it verbatim; only
     * the backend instance and the per-job lifecycle differ.
     */
    const streamAssignment = async (
      assignmentId: string,
      activeBackend: InferenceBackend,
      prompt: string,
      maxTokens: number,
      sampling?: SamplingOptions,
    ): Promise<void> => {
      const generation = new AbortController();
      const onStop = (): void => generation.abort();
      stopSignal.addEventListener('abort', onStop, { once: true });
      if (stopSignal.aborted) {
        // Shutdown won the race with accept: do not start generating.
        generation.abort();
      }

      const chunks: TokenChunk[] = [];
      let postedCount = 0;
      let postError: unknown = null;
      let drain: Promise<void> | null = null;

      const drainOnce = async (): Promise<void> => {
        while (!postError && chunks.length >= TOKEN_BATCH_MAX) {
          const batch = chunks.splice(0, TOKEN_BATCH_MAX);
          try {
            await client.postTokens(assignmentId, batch);
            postedCount += batch.length;
            tokensProduced += batch.length;
            publishStatus();
          } catch (error) {
            // A lost token response is unrecoverable (retry would 409 on
            // INVALID_CHUNKS). Stop generating; the loop rejects below.
            postError = error;
            generation.abort();
          }
        }
      };
      const ensureDrain = (): Promise<void> => {
        if (drain === null) {
          drain = drainOnce().finally(() => {
            drain = null;
          });
        }
        return drain;
      };

      try {
        await activeBackend.generate(
          prompt,
          {
            maxTokens,
            signal: generation.signal,
            // Older servers send no `sampling` block: official defaults.
            sampling: sampling ?? DEFAULT_SAMPLING,
          },
          (chunk) => {
            chunks.push(chunk);
            if (chunks.length >= TOKEN_BATCH_MAX) {
              void ensureDrain();
            }
          },
        );
        while (drain !== null) {
          await drain;
        }
        if (postError !== null) {
          throw postError;
        }
        while (chunks.length > 0) {
          const batch = chunks.splice(0, TOKEN_BATCH_MAX);
          try {
            await client.postTokens(assignmentId, batch);
            postedCount += batch.length;
            tokensProduced += batch.length;
            publishStatus();
          } catch (error) {
            postError = error;
            throw error;
          }
        }
      } catch (error) {
        // Let any in-flight token batch settle before leaving the assignment.
        while (drain !== null) {
          await drain;
        }
        if (postError !== null) {
          logger.warn(
            `[worker] token post failed for ${assignmentId}: ${describeError(postError)}`,
          );
          await rejectSafely(
            client,
            assignmentId,
            'token post failed',
            logger,
          );
          return;
        }
        if (isAbortError(error) || stopSignal.aborted) {
          logger.info(`[worker] generation aborted for ${assignmentId}`);
          return;
        }
        logger.warn(
          `[worker] generation failed for ${assignmentId}: ${describeError(error)}`,
        );
        await rejectSafely(client, assignmentId, 'generation failed', logger);
        return;
      } finally {
        stopSignal.removeEventListener('abort', onStop);
      }

      try {
        await client.complete(assignmentId);
        jobsCompleted += 1;
        publishStatus();
        logger.info(
          `[worker] completed ${assignmentId} (${postedCount} tokens)`,
        );
        // A completion may have credited the wallet; refresh without blocking
        // the next poll.
        void refreshWallet();
      } catch (error) {
        logger.warn(
          `[worker] complete failed for ${assignmentId}: ${describeError(error)}`,
        );
      }
    };

    /**
     * RPC rows host layers until the control plane marks the row terminal. The
     * server completes RPC rows itself (Task 3), so this flow never calls
     * `postTokens` or `complete`; the row leaving the claimable list is the
     * teardown signal (same poll, same connection — no new endpoint).
     */
    const hostRpcAssignment = async (
      accepted: AcceptedRpcAssignment,
    ): Promise<void> => {
      const assignmentId = accepted.assignmentId;
      const { firstLayer, lastLayer } = accepted.pipeline;
      logger.info(
        `[worker] hosting rpc layers ${firstLayer}-${lastLayer} for ${assignmentId}`,
      );

      try {
        // Accept is only issued after the listener is up (startup plus the
        // pre-accept ensure in handleAssignment), so ACCEPTED ⟹ listening.
        logger.info(`[worker] rpc backend listening for ${assignmentId}`);
        while (!stopSignal.aborted) {
          let assignments: AssignmentSummary[];
          try {
            assignments = await client.pollAssignments();
          } catch (error) {
            if (stopSignal.aborted) {
              break;
            }
            logger.warn(
              `[worker] poll failed while hosting ${assignmentId}: ${describeError(error)}`,
            );
            await sleep(pollIntervalMs, stopSignal);
            continue;
          }
          if (!assignments.some((entry) => entry.assignmentId === assignmentId)) {
            break;
          }
          await sleep(pollIntervalMs, stopSignal);
        }
      } finally {
        // Prompt teardown: a cancelled pipeline job must not squat VRAM past
        // its lease (Review Focus line 4). The host is restarted before the
        // next accept, which is what preserves ACCEPTED ⟹ listening.
        try {
          await stopRpcHost();
        } catch (error) {
          logger.warn(
            `[worker] rpc backend stop failed for ${assignmentId}: ${describeError(error)}`,
          );
        }
        logger.info(`[worker] rpc backend stopped for ${assignmentId}`);
      }
    };

    const handleAssignment = async (
      assignment: AssignmentSummary,
    ): Promise<void> => {
      const assignmentId = assignment.assignmentId;

      // Local policy wins over the scheduler (spec §5.4): never accept work
      // above the operator's declared VRAM budget or outside the model
      // allow-list. Rejecting without accepting lets the scheduler replan.
      if (!isAssignmentWithinPolicy(config, assignment)) {
        logger.warn(
          `[worker] assignment ${assignmentId} exceeds local policy; rejecting`,
        );
        await rejectSafely(
          client,
          assignmentId,
          'exceeds-local-policy',
          logger,
        );
        return;
      }

      // Fix A ordering: an rpc worker may only ACCEPT while its backend is
      // listening. The startup start covers the first job; this ensure covers
      // every job after a previous teardown. A failure rejects the READY row
      // without accepting, so the scheduler can replan instead of the front
      // dialing a dead peer.
      if (rpcRole) {
        try {
          await ensureRpcHost();
        } catch (error) {
          logger.warn(
            `[worker] rpc backend failed before accept for ${assignmentId}: ${describeError(error)}`,
          );
          await rejectSafely(
            client,
            assignmentId,
            'rpc backend failed to start',
            logger,
          );
          return;
        }
      }

      let accepted: AcceptResult;
      try {
        accepted = await client.accept(assignmentId);
      } catch (error) {
        logger.warn(
          `[worker] accept failed for ${assignmentId}: ${describeError(error)}`,
        );
        return;
      }

      if (accepted.outcome !== 'ACCEPTED') {
        logger.info(
          `[worker] assignment ${assignmentId} not acceptable (${accepted.code}); rejecting`,
        );
        try {
          await client.reject(
            assignmentId,
            `accept returned ${accepted.code}`.slice(0, 500),
          );
        } catch (error) {
          logger.warn(
            `[worker] reject failed for ${assignmentId}: ${describeError(error)}`,
          );
        }
        return;
      }

      // From here on this worker owns the stage: the desktop core sees
      // EXECUTING (with the job id) until teardown, then IDLE again.
      beginExecution(assignment.jobId);
      try {
        // Pipeline branches. `pipeline` absent is the untouched single flow.
        if (isRpcAssignment(accepted)) {
          logger.info(`[worker] accepted rpc assignment ${assignmentId}`);
          await hostRpcAssignment(accepted);
          return;
        }

        if (isFrontAssignment(accepted)) {
          logger.info(
            `[worker] accepted front ${assignmentId} (prompt ${accepted.prompt.length} chars, maxTokens ${accepted.maxTokens})`,
          );
          let front: FrontPipelineBackend;
          try {
            front =
              options.createFrontBackend?.(accepted) ??
              createFrontBackend(config, accepted);
            // start() verifies MODEL_DIR/<sha>.gguf before spawning any child
            // (Review Focus line 3) and waits for /health.
            await front.start();
          } catch (error) {
            logger.warn(
              `[worker] front backend failed for ${assignmentId}: ${describeError(error)}`,
            );
            await rejectSafely(
              client,
              assignmentId,
              'front backend failed to start',
              logger,
            );
            return;
          }

          try {
            await streamAssignment(
              assignmentId,
              front,
              accepted.prompt,
              accepted.maxTokens,
              accepted.sampling,
            );
          } finally {
            await front.stop();
          }
          return;
        }

        // Single-worker flow: unchanged.
        logger.info(
          `[worker] accepted ${assignmentId} (prompt ${accepted.prompt.length} chars, maxTokens ${accepted.maxTokens})`,
        );
        await streamAssignment(
          assignmentId,
          backend,
          accepted.prompt,
          accepted.maxTokens,
          accepted.sampling,
        );
      } finally {
        endExecution();
      }
    };

    try {
      while (!stopSignal.aborted) {
        let assignments: AssignmentSummary[];
        try {
          assignments = await client.pollAssignments();
        } catch (error) {
          if (stopSignal.aborted) {
            break;
          }
          logger.warn(`[worker] poll failed: ${describeError(error)}`);
          await sleep(pollIntervalMs, stopSignal);
          continue;
        }

        if (assignments.length === 0) {
          await sleep(pollIntervalMs, stopSignal);
          continue;
        }

        for (const assignment of assignments) {
          if (stopSignal.aborted) {
            break;
          }
          await handleAssignment(assignment);
        }
      }
    } finally {
      clearInterval(heartbeatTimer);
      clearInterval(walletTimer);
      // Idle rpc workers still hold the listener; release it on shutdown so a
      // stale ggml-rpc-server never outlives the loop.
      try {
        await stopRpcHost();
      } catch (error) {
        logger.warn(
          `[worker] rpc backend stop on shutdown failed: ${describeError(error)}`,
        );
      }
    }
  } finally {
    detachControl();
    detachSignals();
  }
}

async function rejectSafely(
  client: WorkerLoopClient,
  assignmentId: string,
  reason: string,
  logger: WorkerLogger,
): Promise<void> {
  try {
    await client.reject(assignmentId, reason);
  } catch (error) {
    logger.warn(
      `[worker] reject failed for ${assignmentId}: ${describeError(error)}`,
    );
  }
}

/**
 * Process entrypoint used by both the CLI (`tsx src/index.ts`) and the
 * single-file desktop sidecar (`src/sidecar.ts`). Exported so the bundler entry
 * can invoke it directly: a bundled single-file executable has no source
 * `import.meta.url` to compare against `process.argv[1]`.
 */
export async function main(): Promise<void> {
  const config = loadConfig();

  // Ollama is an installable prerequisite, not a code bug: report it as one
  // actionable line and exit 2 before any polling loop can produce a stack
  // trace (Task 4, Step 4).
  if (config.backend === 'ollama') {
    try {
      await assertOllamaReachable(config.ollamaHost ?? DEFAULT_OLLAMA_HOST);
    } catch (error) {
      console.error(`[worker] prerequisite missing: ${describeError(error)}`);
      process.exitCode = 2;
      return;
    }
  }

  const backend = createBackend(config);
  // R-1: persist every rotated refresh token next to the device key. A write
  // failure must not kill a running worker; it only means a later start may
  // ask for a fresh enrollment token again.
  const saveSession = refreshTokenWriter(config.deviceKeyPath);
  const client = new WorkerClient(config, {
    onRefreshToken: async (refreshToken) => {
      try {
        await saveSession(refreshToken);
      } catch (error) {
        console.warn(
          `[worker] could not save the device session: ${describeError(error)}`,
        );
      }
    },
  });

  // The desktop core (Task 4) generates a per-launch token and reads the port
  // from this exact stdout line. Without a token no endpoint is opened, so a
  // bare CLI run keeps its previous behaviour.
  //
  // `WorkerClient` is also the sidecar's chat proxy (worker-chat design,
  // Task 2): `hasSession` answers 503 `NO_SESSION` locally until the session
  // exists, then `chat()` posts the authenticated completion. The client is
  // the same object the loop uses, so the handler tracks the live session.
  const statusToken = process.env.SIDECAR_STATUS_TOKEN?.trim();
  const status =
    statusToken === undefined || statusToken.length === 0
      ? undefined
      : await startStatusServer(statusToken, {
          revoke: client,
          chat: client,
        });
  if (status !== undefined) {
    process.stdout.write(`EASYAI_STATUS_PORT=${status.port}\n`);
  }

  const controlStdin = process.env[SIDECAR_CONTROL_ENV] === '1';

  try {
    await runWorker(config, backend, client, {
      ...(status === undefined ? {} : { status }),
      ...(controlStdin ? { controlStdin: true } : {}),
      bootstrapSession: () => establishSession({ config, client }),
    });
  } finally {
    // The stdin control channel is a live handle on Windows; after a graceful
    // stop it must be released or the process can linger past the core's grace.
    if (controlStdin) {
      process.stdin.destroy();
    }
    await status?.close();
  }
}

/** Runs the CLI entrypoint and maps a fatal error to exit code 1. */
export function runMain(): void {
  main().catch((error: unknown) => {
    console.error(`[worker] fatal: ${describeError(error)}`);
    process.exitCode = 1;
  });
}

const entrypoint =
  process.argv[1] === undefined
    ? null
    : pathToFileURL(path.resolve(process.argv[1])).href;

if (entrypoint !== null && import.meta.url === entrypoint) {
  runMain();
}
