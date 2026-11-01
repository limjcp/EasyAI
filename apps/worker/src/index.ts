import { arch, cpus, freemem, platform, release, totalmem } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CannedBackend,
  DEFAULT_OLLAMA_HOST,
  LlamacppBackend,
  OllamaBackend,
  RpcBackendHost,
  SubprocessBackend,
  isAbortError,
  type InferenceBackend,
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
  logger?: WorkerLogger;
  /**
   * Builds the front worker's backend for a pipeline accept. Tests inject a
   * stub; production builds `LlamacppBackend` from the accept block.
   */
  createFrontBackend?: (
    accepted: AcceptedFrontAssignment,
  ) => FrontPipelineBackend;
  /**
   * Builds the RPC layer host for a pipeline accept. Tests inject a stub;
   * production builds `RpcBackendHost` from `GGML_RPC_SERVER_BIN`/`RPC_LISTEN_PORT`.
   */
  createRpcHost?: (accepted: AcceptedRpcAssignment) => RpcPipelineHost;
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
 * `os` + process memory only; GPU telemetry is a later milestone. Until then
 * the heartbeat reports the operator-declared VRAM budget, which is also the
 * value the scheduler filters on (`0` makes high-VRAM plans ineligible).
 */
export function sampleHardware(
  config: Pick<WorkerConfig, 'vramMb'> = {},
): HardwareSample {
  return {
    availableRamMb: Math.max(0, Math.round(freemem() / MIB)),
    availableVramMb: config.vramMb ?? 0,
    gpuUtilization: 0,
    temperatureC: 0,
  };
}

export function sampleCapabilities(config: WorkerConfig): CapabilitiesReport {
  const cpuList = cpus();
  const memory = process.memoryUsage();
  const vramMb = config.vramMb ?? 0;
  return {
    cpuJson: {
      model: cpuList[0]?.model ?? 'unknown',
      cores: cpuList.length,
      arch: arch(),
      platform: platform(),
      release: release(),
    },
    gpuJson: { telemetry: 'unavailable', vramAvailableMb: vramMb },
    ramTotalMb: Math.max(0, Math.round(totalmem() / MIB)),
    ramAvailableMb: Math.max(0, Math.round(freemem() / MIB)),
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

  try {
    const registered = await client.register();
    logger.info(`[worker] registered ${registered.workerId}`);

    await client.reportCapabilities(sampleCapabilities(config));
    logger.info('[worker] capabilities reported');

    let heartbeatInFlight = false;
    const heartbeat = async (): Promise<void> => {
      if (heartbeatInFlight || stopSignal.aborted) {
        return;
      }
      heartbeatInFlight = true;
      try {
        await client.heartbeat(sampleHardware(config));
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

    await heartbeat();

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
          { maxTokens, signal: generation.signal },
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
        logger.info(
          `[worker] completed ${assignmentId} (${postedCount} tokens)`,
        );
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

      let host: RpcPipelineHost;
      try {
        host = options.createRpcHost?.(accepted) ?? createRpcHost(config);
      } catch (error) {
        logger.warn(
          `[worker] rpc backend unavailable for ${assignmentId}: ${describeError(error)}`,
        );
        await rejectSafely(client, assignmentId, 'rpc backend unavailable', logger);
        return;
      }

      try {
        // Resolves only once the port accepts connections; the front's accept
        // rendezvous depends on that readiness.
        await host.start();
      } catch (error) {
        logger.warn(
          `[worker] rpc backend failed for ${assignmentId}: ${describeError(error)}`,
        );
        await rejectSafely(
          client,
          assignmentId,
          'rpc backend failed to start',
          logger,
        );
        return;
      }

      try {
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
        // its lease (Review Focus line 4).
        await host.stop();
        logger.info(`[worker] rpc backend stopped for ${assignmentId}`);
      }
    };

    const handleAssignment = async (
      assignment: AssignmentSummary,
    ): Promise<void> => {
      const assignmentId = assignment.assignmentId;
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
      );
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
    }
  } finally {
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

async function main(): Promise<void> {
  const config = loadConfig();
  const backend = createBackend(config);
  const client = new WorkerClient(config);
  await runWorker(config, backend, client);
}

const entrypoint =
  process.argv[1] === undefined
    ? null
    : pathToFileURL(path.resolve(process.argv[1])).href;

if (entrypoint !== null && import.meta.url === entrypoint) {
  main().catch((error: unknown) => {
    console.error(`[worker] fatal: ${describeError(error)}`);
    process.exitCode = 1;
  });
}
