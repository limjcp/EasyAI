import { arch, cpus, freemem, platform, release, totalmem } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CannedBackend,
  DEFAULT_OLLAMA_HOST,
  OllamaBackend,
  SubprocessBackend,
  isAbortError,
  type InferenceBackend,
  type TokenChunk,
} from './backend.js';
import {
  PROTOCOL_VERSION,
  TOKEN_BATCH_MAX,
  WorkerClient,
  type AcceptResult,
  type AssignmentSummary,
  type CapabilitiesReport,
  type HardwareSample,
} from './client.js';
import { loadConfig, type WorkerConfig } from './config.js';

/**
 * Worker main loop (worker-execution plan, Task 4).
 *
 * Lifecycle: register → report capabilities → heartbeat every 10 s (against
 * the server's 30 s TTL) → poll → accept → generate → post tokens in batches of
 * at most 128 → complete. A non-ACCEPTED accept is answered with `/reject` so
 * the scheduler can replan; generation failures reject for the same reason.
 *
 * Privacy: prompt text is passed to the backend and never logged (only its
 * length); token text is kept in memory, posted in order, and never logged.
 */

export {
  CANNED_TOKENS,
  CannedBackend,
  DEFAULT_OLLAMA_HOST,
  OllamaBackend,
  SubprocessBackend,
  isAbortError,
  type GenerateOptions,
  type InferenceBackend,
  type OllamaBackendOptions,
  type TokenChunk,
  type TokenSink,
} from './backend.js';
export {
  DEFAULT_CONTROL_PLANE_URL,
  DEFAULT_DEVICE_KEY_PATH,
  loadConfig,
  type BackendKind,
  type WorkerConfig,
} from './config.js';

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

export interface RunWorkerOptions {
  /** Stops the loop after in-flight posts finish. Installed for signals by default. */
  signal?: AbortSignal;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  logger?: WorkerLogger;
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
      backend: config.backend,
      protocolVersion: PROTOCOL_VERSION,
      maxTokensPerBatch: TOKEN_BATCH_MAX,
      processRssMb: Math.max(0, Math.round(memory.rss / MIB)),
    },
  };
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
  return new CannedBackend();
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

      const { prompt, maxTokens } = accepted;
      logger.info(
        `[worker] accepted ${assignmentId} (prompt ${prompt.length} chars, maxTokens ${maxTokens})`,
      );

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
        await backend.generate(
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
