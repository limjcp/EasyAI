/**
 * Worker execution routes (`/v1/worker/assignments*`, worker-execution plan
 * Task 2).
 *
 * Poll → accept → tokens → complete is the worker-side half of the execution
 * protocol:
 * - poll lists the worker's claimable assignments for each job's current
 *   attempt;
 * - accept is the only place the prompt is returned, and it comes from the
 *   ephemeral Redis hold (never Postgres);
 * - tokens appends `{token,index}` chunks to the assignment's Redis Stream
 *   after validating request-level caps and index continuity;
 * - complete marks the assignment done and appends the imported `STREAM_EOF`
 *   marker at the next contiguous index so `StreamTokenExecutor` can end.
 *
 * Privacy: token text and prompt text are execution payload. This module
 * never logs chunk contents and never persists either value.
 */

import { isIP } from 'node:net';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authenticateWorker } from '../auth/middleware.js';
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  isPipelinePlan,
} from '../jobs/service.js';
import { readPromptHold } from '../jobs/promptHold.js';
import { STREAM_EOF, appendTokenChunks } from '../jobs/tokenStream.js';
import { getRedis } from '../redis/client.js';
import { tokensKey } from '../redis/keys.js';
import {
  WorkerRegistryError,
  acceptAssignment,
  completeAssignment,
  latestBackendCapabilities,
  listAssignmentSiblings,
  listClaimableAssignments,
  loadModelShard,
  requireAcceptableAssignment,
  requireExecutableAssignment,
  type ModelShardRecord,
  type SiblingAssignment,
} from '../workers/registry.js';
import {
  assignmentParamsSchema,
  correlationId,
  handleRouteError,
  parse,
  rejectIncompatibleProtocol,
  requireWorker,
  sendError,
} from './workerHttp.js';

/** Request-level chunk cap; Task 4 batches generation output in this size. */
export const TOKEN_BATCH_MAX = 128;

/**
 * Grace period for the gateway's submit → hold-write window. `submitJob`
 * makes the assignment READY before `executeWorkerJob` writes the prompt hold,
 * so a fast worker can poll and accept a few milliseconds too early. Waiting
 * briefly turns that into a successful accept instead of a 409 + reject.
 */
export const PROMPT_HOLD_GRACE_MS = 500;
const PROMPT_HOLD_POLL_MS = 25;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readPromptHoldWithGrace(
  jobId: string,
): Promise<string | null> {
  const deadline = Date.now() + PROMPT_HOLD_GRACE_MS;
  let prompt = await readPromptHold(jobId);
  while (prompt === null && Date.now() < deadline) {
    await sleep(PROMPT_HOLD_POLL_MS);
    prompt = await readPromptHold(jobId);
  }
  return prompt;
}

/**
 * Front → RPC rendezvous budget. An RPC worker returns ACCEPTED only after its
 * ggml-rpc-server is listening (Task 4 bounds spawn + TCP-ready at 30 s), so
 * this window covers spawn plus control-plane polling; no extra slack.
 */
export const RPC_READY_WAIT_MS = 60_000;

/** Sibling-row poll cadence while the front waits for its RPC peers. */
export const RPC_READY_POLL_MS = 100;

/**
 * Route-level timing seam. Tests shorten the rendezvous wait through this
 * object instead of sleeping the production 60 s; the exported constants above
 * stay the production values.
 */
export const pipelineAcceptTiming = {
  rpcReadyWaitMs: RPC_READY_WAIT_MS,
  rpcReadyPollMs: RPC_READY_POLL_MS,
};

/** The plan-stage fields a pipeline accept response needs. */
interface PipelineStageEntry {
  stageIndex: number;
  workerGroup: string;
  llamacppBuild?: string;
  shardKey?: string;
  firstLayer?: number;
  lastLayer?: number;
}

function planRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function optionalNonEmptyString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value.trim().length > 0
    ? value
    : undefined;
}

function optionalLayer(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0
    ? value
    : undefined;
}

/**
 * Pipeline stages from the job's execution plan, ordered by stageIndex.
 * Malformed entries are dropped, so an unknown stage fails closed at accept
 * instead of silently degrading to the single-worker path.
 */
function pipelineStageEntries(planJson: unknown): PipelineStageEntry[] {
  const plan = planRecord(planJson);
  const rawStages = plan?.stages;
  if (!Array.isArray(rawStages)) {
    return [];
  }

  const stages: PipelineStageEntry[] = [];
  for (const raw of rawStages) {
    const record = planRecord(raw);
    if (!record) {
      continue;
    }
    const stageIndex = record.stageIndex;
    if (
      typeof stageIndex !== 'number' ||
      !Number.isInteger(stageIndex) ||
      stageIndex < 0
    ) {
      continue;
    }
    const workerGroup = optionalNonEmptyString(record, 'workerGroup');
    if (workerGroup === undefined) {
      continue;
    }
    const llamacppBuild = optionalNonEmptyString(record, 'llamacppBuild');
    const shardKey = optionalNonEmptyString(record, 'shardKey');
    const firstLayer = optionalLayer(record, 'firstLayer');
    const lastLayer = optionalLayer(record, 'lastLayer');
    stages.push({
      stageIndex,
      workerGroup,
      ...(llamacppBuild === undefined ? {} : { llamacppBuild }),
      ...(shardKey === undefined ? {} : { shardKey }),
      ...(firstLayer === undefined ? {} : { firstLayer }),
      ...(lastLayer === undefined ? {} : { lastLayer }),
    });
  }
  return stages.sort((left, right) => left.stageIndex - right.stageIndex);
}

function advertisedBuild(
  capabilities: Record<string, unknown> | null | undefined,
): string | undefined {
  const value = capabilities?.llamacppBuild;
  return typeof value === 'string' && value.trim().length > 0
    ? value
    : undefined;
}

/**
 * Manifest shard for a stage. The row is authoritative for the layer range; a
 * plan that disagrees is a corrupt group and must fail closed.
 */
async function stageShard(
  modelId: string,
  stage: PipelineStageEntry,
): Promise<ModelShardRecord> {
  if (stage.shardKey === undefined) {
    throw new WorkerRegistryError(
      500,
      'INTERNAL',
      'pipeline stage has no shard key',
    );
  }
  const shard = await loadModelShard(modelId, stage.shardKey);
  if (!shard) {
    throw new WorkerRegistryError(500, 'INTERNAL', 'pipeline shard is missing');
  }
  if (
    (stage.firstLayer !== undefined && stage.firstLayer !== shard.firstLayer) ||
    (stage.lastLayer !== undefined && stage.lastLayer !== shard.lastLayer)
  ) {
    throw new WorkerRegistryError(
      500,
      'INTERNAL',
      'pipeline shard range mismatch',
    );
  }
  return shard;
}

const DIAL_HOST_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const DIAL_PORT_PATTERN = /^\d{1,5}$/;

function validDialPort(text: string): boolean {
  if (!DIAL_PORT_PATTERN.test(text)) {
    return false;
  }
  const port = Number(text);
  return port >= 1 && port <= 65535;
}

/**
 * "Unroutable by construction" gate: the advertised address must be a
 * `host:port` (or bracketed IPv6) the front worker can dial. A bare token like
 * `invalid` fails here, before the front row is mutated to ACCEPTED.
 */
function isDialablePeerAddress(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  const address = value.trim();
  if (address.length === 0 || address.length > 255) {
    return false;
  }

  if (address.startsWith('[')) {
    const match = /^\[([0-9A-Fa-f:.]+)\]:(\d{1,5})$/.exec(address);
    return match !== null && isIP(match[1]) === 6 && validDialPort(match[2]);
  }

  const separator = address.lastIndexOf(':');
  if (separator <= 0 || separator === address.length - 1) {
    return false;
  }
  const host = address.slice(0, separator);
  if (
    host.includes(':') ||
    !validDialPort(address.slice(separator + 1))
  ) {
    return false;
  }
  if (/^[0-9.]+$/.test(host)) {
    // Numeric hosts must be a real IPv4 literal; 999.1.1.1 is not dialable.
    return isIP(host) === 4;
  }
  return DIAL_HOST_PATTERN.test(host);
}

const TERMINAL_SIBLING_STATUSES = new Set([
  'COMPLETED',
  'FAILED',
  'REJECTED',
  'RELEASED',
  'EXPIRED',
]);

/**
 * Front accept rendezvous: wait until every rpc-stage row of this attempt is
 * ACCEPTED. RPC accepts publish ACCEPTED only after their backend is
 * listening, so this wait is also the TCP-ready wait. Fail fast when a peer
 * leaves the group; otherwise the wait is bounded by RPC_READY_WAIT_MS.
 */
async function waitForRpcPeers(
  jobId: string,
  attempt: number,
  rpcStageIndexes: ReadonlySet<number>,
): Promise<SiblingAssignment[]> {
  if (rpcStageIndexes.size === 0) {
    return [];
  }

  const deadline = Date.now() + pipelineAcceptTiming.rpcReadyWaitMs;
  while (true) {
    const siblings = (await listAssignmentSiblings(jobId, attempt)).filter(
      (row) => rpcStageIndexes.has(row.stageIndex),
    );
    if (siblings.some((row) => TERMINAL_SIBLING_STATUSES.has(row.status))) {
      throw new WorkerRegistryError(
        409,
        'RPC_NOT_READY',
        'an rpc peer left the group',
      );
    }

    const ready =
      siblings.length === rpcStageIndexes.size &&
      siblings.every((row) => row.status === 'ACCEPTED');
    if (ready) {
      return siblings.sort(
        (left, right) => left.stageIndex - right.stageIndex,
      );
    }

    if (Date.now() >= deadline) {
      throw new WorkerRegistryError(
        409,
        'RPC_NOT_READY',
        'rpc peers did not become ready',
      );
    }
    await sleep(pipelineAcceptTiming.rpcReadyPollMs);
  }
}

/**
 * Resolves each accepted rpc row's latest advertised `rpcListenAddr` into the
 * front's `rpcPeers`, in stage order. Addresses are topology, never content:
 * they are returned to the front worker but never logged.
 */
async function resolveRpcPeers(
  siblings: readonly SiblingAssignment[],
): Promise<Array<{ assignmentId: string; address: string }>> {
  const capabilities = await latestBackendCapabilities(
    siblings.map((row) => row.workerId),
  );
  const peers: Array<{ assignmentId: string; address: string }> = [];
  for (const sibling of siblings) {
    const address = capabilities.get(sibling.workerId)?.rpcListenAddr;
    if (!isDialablePeerAddress(address)) {
      throw new WorkerRegistryError(
        409,
        'RPC_NOT_READY',
        'rpc peer address is not dialable',
      );
    }
    peers.push({ assignmentId: sibling.assignmentId, address });
  }
  return peers;
}

/** Shared front/single-worker hold read: 409 without mutating the row. */
async function readPromptForAccept(
  request: FastifyRequest,
  reply: FastifyReply,
  assignmentId: string,
  jobId: string,
): Promise<string | null> {
  const prompt = await readPromptHoldWithGrace(jobId);
  if (prompt === null) {
    request.log.warn(
      { assignmentId, jobId },
      'prompt hold missing or expired',
    );
    sendError(reply, 409, 'ASSIGNMENT_NOT_READY');
    return null;
  }
  return prompt;
}

const tokensBodySchema = z
  .object({
    chunks: z.array(
      z.object({
        token: z.string(),
        index: z.number().int().min(0),
      }),
    ),
  })
  .passthrough();

/**
 * Index of the last entry currently in the assignment's stream, or `null`
 * when the stream is empty. `XREVRANGE ... COUNT 1` keeps this O(1); the
 * value is authoritative for continuity checks because the transport has no
 * counter of its own.
 */
async function lastTokenIndex(assignmentId: string): Promise<number | null> {
  const redis = await getRedis();
  const entry = await redis.xLastEntry(tokensKey(assignmentId));
  if (!entry) {
    return null;
  }
  const raw = entry.fields.index;
  const index = raw === undefined ? Number.NaN : Number(raw);
  if (!Number.isSafeInteger(index) || index < 0) {
    // Never include the token text: only entry/index shape is loggable.
    throw new Error('malformed token stream entry');
  }
  return index;
}

export function registerWorkerExecRoutes(app: FastifyInstance): void {
  app.register(
    async (scope) => {
      scope.addHook('onSend', async (request, reply, payload) => {
        reply.header('x-request-id', correlationId(request));
        return payload;
      });

      scope.get(
        '/assignments',
        { preHandler: authenticateWorker },
        async (request, reply) => {
          try {
            if (rejectIncompatibleProtocol(request, reply)) {
              return reply;
            }
            if (!requireWorker(request, reply)) {
              return reply;
            }
            const assignments = await listClaimableAssignments(
              request.worker.id,
            );
            return reply.code(200).send({ assignments });
          } catch (error) {
            return handleRouteError(request, reply, error);
          }
        },
      );

      scope.post(
        '/assignments/:id/accept',
        { preHandler: authenticateWorker },
        async (request, reply) => {
          try {
            if (rejectIncompatibleProtocol(request, reply)) {
              return reply;
            }
            if (!requireWorker(request, reply)) {
              return reply;
            }
            const params = parse(
              assignmentParamsSchema,
              request.params,
              reply,
            );
            if (!params) {
              return reply;
            }

            const pending = await requireAcceptableAssignment(
              request.worker.id,
              params.id,
            );

            // Pipeline plans branch by this row's stage role. A single-worker
            // plan (`isPipelinePlan` false) never enters this block and keeps
            // the original response shape byte-identically.
            const pipelineStages = isPipelinePlan(pending.planJson)
              ? pipelineStageEntries(pending.planJson)
              : null;
            let frontStage: PipelineStageEntry | null = null;
            let frontBuild: string | undefined;
            let rpcStageIndexes: ReadonlySet<number> = new Set();

            if (pipelineStages !== null) {
              const stage = pipelineStages.find(
                (entry) => entry.stageIndex === pending.stageIndex,
              );
              if (
                !stage ||
                (stage.workerGroup !== 'front' &&
                  stage.workerGroup !== 'rpc')
              ) {
                request.log.warn(
                  {
                    assignmentId: pending.assignmentId,
                    jobId: pending.jobId,
                    stageIndex: pending.stageIndex,
                  },
                  'pipeline stage has no usable role',
                );
                return sendError(reply, 409, 'ASSIGNMENT_NOT_READY');
              }

              const capabilities = (
                await latestBackendCapabilities([request.worker.id])
              ).get(request.worker.id) ?? null;
              const workerBuild = advertisedBuild(capabilities);
              if (
                stage.llamacppBuild !== undefined &&
                workerBuild !== stage.llamacppBuild
              ) {
                request.log.warn(
                  {
                    assignmentId: pending.assignmentId,
                    jobId: pending.jobId,
                    stageIndex: pending.stageIndex,
                    role: stage.workerGroup,
                  },
                  'pipeline llama.cpp build skew',
                );
                return sendError(reply, 409, 'BUILD_SKEW');
              }
              const build = stage.llamacppBuild ?? workerBuild;

              if (stage.workerGroup === 'rpc') {
                // RPC rows carry no prompt and never read the hold. The shard
                // block comes from the plan stage + manifest row (sha is
                // informational only: RPC needs no weights).
                const shard = await stageShard(pending.modelId, stage);
                const accepted = await acceptAssignment(
                  request.worker.id,
                  params.id,
                );
                return reply.code(200).send({
                  assignmentId: accepted.assignmentId,
                  jobId: accepted.jobId,
                  pipeline: {
                    role: 'rpc',
                    shardKey: shard.shardKey,
                    firstLayer: shard.firstLayer,
                    lastLayer: shard.lastLayer,
                    ...(build === undefined
                      ? {}
                      : { llamacppBuild: build }),
                  },
                });
              }

              frontStage = stage;
              frontBuild = build;
              rpcStageIndexes = new Set(
                pipelineStages
                  .filter((entry) => entry.workerGroup === 'rpc')
                  .map((entry) => entry.stageIndex),
              );
            }

            // Read the hold BEFORE the conditional update: an expired/missing
            // hold must fail closed without leaving the row ACCEPTED (which
            // would force a /reject + replan on the retry). The short grace
            // window absorbs the submit → hold-write race. The residual
            // check-then-act window is acceptable: a concurrent accept still
            // loses the conditional update and gets 409.
            const prompt = await readPromptForAccept(
              request,
              reply,
              pending.assignmentId,
              pending.jobId,
            );
            if (prompt === null) {
              return reply;
            }

            if (frontStage !== null) {
              // The front only accepts once every RPC participant is
              // ACCEPTED (i.e. listening). Failures here leave this row READY.
              let rpcPeers: Array<{
                assignmentId: string;
                address: string;
              }>;
              try {
                const siblings = await waitForRpcPeers(
                  pending.jobId,
                  pending.attempt,
                  rpcStageIndexes,
                );
                rpcPeers = await resolveRpcPeers(siblings);
              } catch (error) {
                if (
                  error instanceof WorkerRegistryError &&
                  error.code === 'RPC_NOT_READY'
                ) {
                  request.log.warn(
                    {
                      assignmentId: pending.assignmentId,
                      jobId: pending.jobId,
                      stageIndex: pending.stageIndex,
                    },
                    'rpc peer rendezvous not ready',
                  );
                }
                throw error;
              }

              const shard = await stageShard(pending.modelId, frontStage);
              const accepted = await acceptAssignment(
                request.worker.id,
                params.id,
              );
              return reply.code(200).send({
                assignmentId: accepted.assignmentId,
                jobId: accepted.jobId,
                prompt,
                maxTokens:
                  accepted.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
                ...(accepted.sampling ? { sampling: accepted.sampling } : {}),
                pipeline: {
                  role: 'front',
                  rpcPeers,
                  ggufSha256: shard.sha256,
                  // Manifest size is informational; null = unknown → 0.
                  ggufSizeBytes: shard.sizeBytes ?? 0,
                  ...(frontBuild === undefined
                    ? {}
                    : { llamacppBuild: frontBuild }),
                },
              });
            }

            const accepted = await acceptAssignment(
              request.worker.id,
              params.id,
            );
            return reply.code(200).send({
              assignmentId: accepted.assignmentId,
              jobId: accepted.jobId,
              prompt,
              maxTokens: accepted.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
              ...(accepted.sampling ? { sampling: accepted.sampling } : {}),
            });
          } catch (error) {
            return handleRouteError(request, reply, error);
          }
        },
      );

      scope.post(
        '/assignments/:id/tokens',
        { preHandler: authenticateWorker },
        async (request, reply) => {
          try {
            if (rejectIncompatibleProtocol(request, reply)) {
              return reply;
            }
            if (!requireWorker(request, reply)) {
              return reply;
            }
            const params = parse(
              assignmentParamsSchema,
              request.params,
              reply,
            );
            if (!params) {
              return reply;
            }
            const body = parse(tokensBodySchema, request.body, reply);
            if (!body) {
              return reply;
            }
            // 413 is the contract for an over-cap batch; a zod `.max()` here
            // would surface as 400 instead.
            if (body.chunks.length > TOKEN_BATCH_MAX) {
              return sendError(reply, 413, 'PAYLOAD_TOO_LARGE');
            }

            await requireExecutableAssignment(
              request.worker.id,
              params.id,
            );

            const last = await lastTokenIndex(params.id);
            let expected = last === null ? 0 : last + 1;
            for (const chunk of body.chunks) {
              if (chunk.index !== expected) {
                return sendError(reply, 409, 'INVALID_CHUNKS');
              }
              expected += 1;
            }

            await appendTokenChunks(params.id, body.chunks);
            return reply.code(200).send({ accepted: body.chunks.length });
          } catch (error) {
            return handleRouteError(request, reply, error);
          }
        },
      );

      scope.post(
        '/assignments/:id/complete',
        { preHandler: authenticateWorker },
        async (request, reply) => {
          try {
            if (rejectIncompatibleProtocol(request, reply)) {
              return reply;
            }
            if (!requireWorker(request, reply)) {
              return reply;
            }
            const params = parse(
              assignmentParamsSchema,
              request.params,
              reply,
            );
            if (!params) {
              return reply;
            }

            await completeAssignment(request.worker.id, params.id);
            // The terminator is appended at the next contiguous index; the
            // executor validates it exactly like a data chunk.
            const last = await lastTokenIndex(params.id);
            await appendTokenChunks(params.id, [
              { token: STREAM_EOF, index: last === null ? 0 : last + 1 },
            ]);
            return reply.code(200).send({ ok: true });
          } catch (error) {
            return handleRouteError(request, reply, error);
          }
        },
      );
    },
    { prefix: '/v1/worker' },
  );
}
