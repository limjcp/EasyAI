import { and, count, desc, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import {
  hardwareProfiles,
  inferenceJobs,
  jobMetrics,
  models,
  workerReputation,
  workers,
} from '../db/schema.js';
import { getRedis } from '../redis/client.js';

/**
 * Public, unauthenticated status snapshot (`GET /v1/public/status`).
 *
 * The response is aggregate-only by construction: worker ids, IPs, regions,
 * prompts, emails, and user ids never enter the body or the log line.
 */

export interface PublicStatusModel {
  key: string;
  revision: string;
  status: 'active';
  activeWorkers: number;
  p50TtftMs: number | null;
}

export interface PublicStatusBody {
  status: 'operational' | 'degraded' | 'unknown';
  generatedAt: string;
  staleAfterSeconds: 30;
  workers: { active: number; total: number };
  models: PublicStatusModel[];
  jobs24h: number;
  tokens24h: number | null;
  p50TtftMs: number | null;
  components: {
    gateway: 'operational';
    scheduler: 'operational' | 'degraded' | 'unknown';
    workerNetwork: 'operational' | 'degraded' | 'unknown';
  };
}

export interface PublicStatusResult {
  httpStatus: 200 | 503;
  body: PublicStatusBody;
}

export interface DeriveOverallStatusInput {
  postgresReachable: boolean;
  redisReachable: boolean;
  activeModels: number;
  activeWorkers: number;
}

/** A reachable API with no capacity is degraded, never green. */
export function deriveOverallStatus(
  input: DeriveOverallStatusInput,
): 'operational' | 'degraded' | 'unknown' {
  if (!input.postgresReachable) {
    return 'unknown';
  }
  if (
    !input.redisReachable ||
    input.activeModels <= 0 ||
    input.activeWorkers <= 0
  ) {
    return 'degraded';
  }
  return 'operational';
}

/**
 * The 503 body contract used when Postgres or the computation fails. All
 * counts are zeroed: the brief's failure contract uses zeroes rather than
 * nulls, and the route must return this exact body for loader failures.
 */
export function publicStatusUnavailable(now: Date = new Date()): PublicStatusResult {
  return {
    httpStatus: 503,
    body: {
      status: 'unknown',
      generatedAt: now.toISOString(),
      staleAfterSeconds: 30,
      workers: { active: 0, total: 0 },
      models: [],
      jobs24h: 0,
      tokens24h: 0,
      p50TtftMs: null,
      components: {
        gateway: 'operational',
        scheduler: 'unknown',
        workerNetwork: 'unknown',
      },
    },
  };
}

/** Public capacity window: a worker is active only while its heartbeat is fresh. */
export const ACTIVE_WORKER_WINDOW_MS = 60_000;
export const STATUS_WINDOW_MS = 24 * 60 * 60 * 1000;
const STATUS_CACHE_TTL_MS = 30_000;

interface DatabaseSnapshot {
  activeWorkers: number;
  totalWorkers: number;
  models: PublicStatusModel[];
  jobs24h: number;
  tokens24h: number | null;
  p50TtftMs: number | null;
}

function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const numeric = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function advertisedModels(
  capabilities: Record<string, unknown> | null,
): string[] {
  if (!capabilities || typeof capabilities !== 'object') {
    return [];
  }
  const advertised = capabilities.models;
  if (!Array.isArray(advertised)) {
    return [];
  }
  return [
    ...new Set(
      advertised.filter(
        (value): value is string =>
          typeof value === 'string' && value.length > 0,
      ),
    ),
  ];
}

const PERCENTILE_CONT_P50 = sql<number | null>`percentile_cont(0.5) within group (order by ${jobMetrics.metricValue})`;

async function probeRedis(): Promise<boolean> {
  try {
    const redis = await getRedis();
    await redis.ping();
    return true;
  } catch {
    // The API is still reachable; Redis loss degrades certainty, not the API.
    return false;
  }
}

async function loadTokens24h(windowStart: Date): Promise<number | null> {
  try {
    const [row] = await db
      .select({
        total: sql<number | null>`coalesce(sum(${jobMetrics.metricValue}), 0)`,
      })
      .from(jobMetrics)
      .innerJoin(inferenceJobs, eq(jobMetrics.jobId, inferenceJobs.id))
      .where(
        and(
          eq(jobMetrics.metricName, 'output_tokens'),
          eq(inferenceJobs.purpose, 'user'),
          gte(inferenceJobs.createdAt, windowStart),
          gte(jobMetrics.observedAt, windowStart),
        ),
      );
    return toNumberOrNull(row?.total) ?? 0;
  } catch {
    // Contract: null only when the metric query itself is unavailable.
    return null;
  }
}

async function loadP50TtftByModel(
  windowStart: Date,
): Promise<Map<string, number>> {
  try {
    const rows = await db
      .select({
        modelId: inferenceJobs.modelId,
        p50: PERCENTILE_CONT_P50,
      })
      .from(jobMetrics)
      .innerJoin(inferenceJobs, eq(jobMetrics.jobId, inferenceJobs.id))
      .where(
        and(
          eq(jobMetrics.metricName, 'time_to_first_token_ms'),
          eq(inferenceJobs.purpose, 'user'),
          gte(inferenceJobs.createdAt, windowStart),
          gte(jobMetrics.observedAt, windowStart),
        ),
      )
      .groupBy(inferenceJobs.modelId);

    const byModel = new Map<string, number>();
    for (const row of rows) {
      const p50 = toNumberOrNull(row.p50);
      if (p50 !== null) {
        byModel.set(row.modelId, p50);
      }
    }
    return byModel;
  } catch {
    return new Map();
  }
}

async function loadP50Ttft(windowStart: Date): Promise<number | null> {
  try {
    const [row] = await db
      .select({ p50: PERCENTILE_CONT_P50 })
      .from(jobMetrics)
      .innerJoin(inferenceJobs, eq(jobMetrics.jobId, inferenceJobs.id))
      .where(
        and(
          eq(jobMetrics.metricName, 'time_to_first_token_ms'),
          eq(inferenceJobs.purpose, 'user'),
          gte(inferenceJobs.createdAt, windowStart),
          gte(jobMetrics.observedAt, windowStart),
        ),
      );
    return toNumberOrNull(row?.p50);
  } catch {
    return null;
  }
}

async function loadDatabaseSnapshot(now: Date): Promise<DatabaseSnapshot> {
  const heartbeatCutoff = new Date(now.getTime() - ACTIVE_WORKER_WINDOW_MS);
  const windowStart = new Date(now.getTime() - STATUS_WINDOW_MS);

  const activeWorkerRows = await db
    .select({ id: workers.id })
    .from(workers)
    .leftJoin(workerReputation, eq(workerReputation.workerId, workers.id))
    .where(
      and(
        eq(workers.status, 'active'),
        gte(workers.lastSeenAt, heartbeatCutoff),
        isNull(workerReputation.quarantinedAt),
      ),
    );
  const activeWorkerIds = activeWorkerRows.map((row) => row.id);

  const [totalWorkersRow] = await db
    .select({ total: count() })
    .from(workers)
    .where(isNull(workers.revokedAt));

  const modelRows = await db
    .select({
      id: models.id,
      key: models.modelKey,
      revision: models.revision,
    })
    .from(models)
    .where(eq(models.status, 'active'))
    .orderBy(models.modelKey, models.revision);

  // The latest observation per worker decides which models it advertises.
  const latestProfiles =
    activeWorkerIds.length === 0
      ? []
      : await db
          .selectDistinctOn([hardwareProfiles.workerId], {
            workerId: hardwareProfiles.workerId,
            backendCapabilities: hardwareProfiles.backendCapabilities,
          })
          .from(hardwareProfiles)
          .where(inArray(hardwareProfiles.workerId, activeWorkerIds))
          .orderBy(hardwareProfiles.workerId, desc(hardwareProfiles.observedAt));

  const activeWorkersByModel = new Map<string, number>();
  for (const profile of latestProfiles) {
    for (const modelKey of advertisedModels(profile.backendCapabilities)) {
      activeWorkersByModel.set(
        modelKey,
        (activeWorkersByModel.get(modelKey) ?? 0) + 1,
      );
    }
  }

  const [jobsRow] = await db
    .select({ total: count() })
    .from(inferenceJobs)
    .where(
      and(
        eq(inferenceJobs.purpose, 'user'),
        gte(inferenceJobs.createdAt, windowStart),
      ),
    );

  const [p50ByModel, p50TtftMs, tokens24h] = await Promise.all([
    loadP50TtftByModel(windowStart),
    loadP50Ttft(windowStart),
    loadTokens24h(windowStart),
  ]);

  const publicModels: PublicStatusModel[] = [];
  for (const model of modelRows) {
    const activeWorkers = activeWorkersByModel.get(model.key) ?? 0;
    if (activeWorkers === 0) {
      // Fixture models with no live worker are invisible, not "live".
      continue;
    }
    publicModels.push({
      key: model.key,
      revision: model.revision,
      status: 'active',
      activeWorkers,
      p50TtftMs: p50ByModel.get(model.id) ?? null,
    });
  }

  return {
    activeWorkers: activeWorkerIds.length,
    totalWorkers: Number(totalWorkersRow?.total ?? 0),
    models: publicModels,
    jobs24h: Number(jobsRow?.total ?? 0),
    tokens24h,
    p50TtftMs,
  };
}

async function computePublicStatus(now: Date): Promise<PublicStatusResult> {
  const [redisReachable, snapshot] = await Promise.all([
    probeRedis(),
    loadDatabaseSnapshot(now),
  ]);

  const status = deriveOverallStatus({
    postgresReachable: true,
    redisReachable,
    activeModels: snapshot.models.length,
    activeWorkers: snapshot.activeWorkers,
  });

  return {
    httpStatus: 200,
    body: {
      status,
      generatedAt: now.toISOString(),
      staleAfterSeconds: 30,
      workers: {
        active: snapshot.activeWorkers,
        total: snapshot.totalWorkers,
      },
      models: snapshot.models,
      jobs24h: snapshot.jobs24h,
      tokens24h: snapshot.tokens24h,
      p50TtftMs: snapshot.p50TtftMs,
      components: {
        gateway: 'operational',
        // Postgres is necessarily reachable here; Redis loss only degrades.
        scheduler: redisReachable ? 'operational' : 'degraded',
        workerNetwork:
          snapshot.activeWorkers > 0 ? 'operational' : 'degraded',
      },
    },
  };
}

let cachedStatus: { computedAt: number; result: PublicStatusResult } | null =
  null;

/**
 * Returns the public status snapshot, cached for 30 s in module scope.
 *
 * Supplying `now` is a test/inspection escape hatch: it bypasses both the read
 * and the write side of the cache so deterministic timestamps stay
 * deterministic.
 */
export async function loadPublicStatus(
  now?: Date,
): Promise<PublicStatusResult> {
  if (
    now === undefined &&
    cachedStatus !== null &&
    Date.now() - cachedStatus.computedAt < STATUS_CACHE_TTL_MS
  ) {
    return cachedStatus.result;
  }

  let result: PublicStatusResult;
  try {
    result = await computePublicStatus(now ?? new Date());
  } catch {
    result = publicStatusUnavailable(now ?? new Date());
  }

  if (now === undefined) {
    cachedStatus = { computedAt: Date.now(), result };
  }
  return result;
}
