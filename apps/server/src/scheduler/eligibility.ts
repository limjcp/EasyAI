import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import {
  hardwareProfiles,
  inferenceJobs,
  jobAssignments,
  workers,
} from '../db/schema.js';
import { getRedis, type RedisStore } from '../redis/client.js';
import { hbKey } from '../redis/keys.js';
import { PROTOCOL_VERSION, isProtocolCompatible } from '../workers/registry.js';

/**
 * Hard eligibility filters (SCHEDULER_DESIGN §3). Every check is fail-closed
 * and independent: no weighted score may compensate for a failed filter.
 */

/** Heartbeats older than this are unusable; Redis TTL is 30 s. */
export const HEARTBEAT_FRESH_MS = 15_000;

/** Tolerance for worker/control-plane clock skew when reading observedAt. */
export const HEARTBEAT_FUTURE_SKEW_MS = 5_000;

/** Memory safety margin demanded over the plan estimate. */
export const MEMORY_SAFETY_FACTOR = 1.15;

/** Failure budget for abuse quarantine. */
export const FAILURE_WINDOW_MS = 60 * 60 * 1000;
export const MAX_FAILURES_PER_WINDOW = 5;

/** LAN-only network floor. */
export const MAX_RTT_MS = 20;
export const MIN_BANDWIDTH_MBPS = 100;

export interface PlanRequest {
  modelKey: string;
  requireVramMb: number;
  requireRamMb?: number;
}

/** Raw heartbeat sample written by Task 4's registry. */
export interface HeartbeatSnapshot {
  workerId?: string;
  availableRamMb: number;
  availableVramMb: number;
  gpuUtilization?: number;
  temperatureC?: number;
  observedAt: string;
}

/**
 * An eligible worker enriched with the fields scoring and reservation need.
 * `workerId` is the DB primary key; `heartbeat` is the raw Redis sample.
 */
export interface WorkerRow {
  workerId: string;
  status: string;
  protocolVersion: string;
  regionCode: string | null;
  lastSeenAt: Date | null;
  hardwareProfileId: string;
  profileObservedAt: Date;
  backendCapabilities: Record<string, unknown> | null;
  benchmarkJson: Record<string, unknown> | null;
  heartbeat: HeartbeatSnapshot;
  availableVramMb: number;
  availableRamMb: number;
  /** min(heartbeat VRAM, GPU budget reported by the contributor). */
  vramBudgetMb: number;
  /** min(heartbeat RAM, contributor RAM budget from the hardware profile). */
  ramBudgetMb: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function parseHeartbeat(raw: string): HeartbeatSnapshot | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const record = asRecord(parsed);
  if (!record) {
    return null;
  }
  const availableRamMb = finiteNonNegative(record.availableRamMb);
  const availableVramMb = finiteNonNegative(record.availableVramMb);
  if (availableRamMb === null || availableVramMb === null) {
    return null;
  }
  if (typeof record.observedAt !== 'string') {
    return null;
  }
  if (Number.isNaN(Date.parse(record.observedAt))) {
    return null;
  }
  return record as unknown as HeartbeatSnapshot;
}

async function readHeartbeat(
  redis: RedisStore,
  workerId: string,
): Promise<HeartbeatSnapshot | null> {
  const raw = await redis.get(hbKey(workerId));
  return raw === null ? null : parseHeartbeat(raw);
}

function tokenList(value: unknown): string[] | null {
  if (typeof value === 'string') {
    const token = value.trim();
    return token.length > 0 ? [token] : [];
  }
  if (Array.isArray(value)) {
    const tokens: string[] = [];
    for (const item of value) {
      if (typeof item !== 'string') {
        return null;
      }
      const token = item.trim();
      if (token.length > 0) {
        tokens.push(token);
      }
    }
    return tokens;
  }
  const record = asRecord(value);
  if (record) {
    return Object.keys(record).filter((key) => key.trim().length > 0);
  }
  return null;
}

function capabilityTokens(
  capabilities: Record<string, unknown>,
  keys: readonly string[],
): string[] | null {
  for (const key of keys) {
    if (capabilities[key] === undefined || capabilities[key] === null) {
      continue;
    }
    return tokenList(capabilities[key]);
  }
  return null;
}

const MODEL_CAPABILITY_FIELDS = [
  'models',
  'modelKeys',
  'supportedModels',
  'model',
  'supportedModel',
] as const;

const BACKEND_CAPABILITY_FIELDS = [
  'backends',
  'runtimes',
  'supportedBackends',
  'backend',
  'runtime',
  'engines',
  'engine',
] as const;

/**
 * The latest hardware profile must prove model and backend support.
 * Accepted JSON shapes (documented contract for workers):
 *   { "models": ["m27"], "backends": ["llama.cpp"] }
 *   { "modelKeys": ["m27"], "runtimes": ["llama.cpp"] }
 *   { "cuda": "12.4" }                       // backend-only legacy workers
 * Arrays and object maps (`{ "m27": {...} }`) are both accepted.
 *
 * A model inventory is mandatory: an unknown model is a hard failure, never
 * silently treated as compatible. Backend names may live in an explicit
 * field or, for compact profiles, at the top level alongside the inventory
 * (`{ "models": ["m27"], "cuda": "12.4" }`).
 */
export function matchesCapabilities(
  capabilities: Record<string, unknown> | null,
  modelKey: string,
): boolean {
  if (!capabilities) {
    return false;
  }

  const models = capabilityTokens(capabilities, MODEL_CAPABILITY_FIELDS);
  if (models === null || !models.includes(modelKey)) {
    return false;
  }

  const backends = capabilityTokens(capabilities, BACKEND_CAPABILITY_FIELDS);
  if (backends !== null) {
    return backends.length > 0;
  }

  // Compact profiles name backends at the top level. Ignore model-inventory
  // keys so a profile that only lists models still fails the backend check.
  const modelFields = new Set<string>(MODEL_CAPABILITY_FIELDS);
  return Object.keys(capabilities).some(
    (key) => key.trim().length > 0 && !modelFields.has(key),
  );
}

function optionalNumber(
  record: Record<string, unknown>,
  key: string,
): { present: boolean; value: number | null } {
  const raw = record[key];
  if (raw === undefined || raw === null) {
    return { present: false, value: null };
  }
  return { present: true, value: finiteNonNegative(raw) };
}

/**
 * `benchmarkJson` is optional for early workers: absent fields pass. A field
 * that is present but malformed fails closed.
 */
export function networkWithinLimits(benchmark: unknown): boolean {
  if (benchmark === null || benchmark === undefined) {
    return true;
  }
  const record = asRecord(benchmark);
  if (!record) {
    return false;
  }

  const rtt = optionalNumber(record, 'rttMs');
  if (rtt.present && (rtt.value === null || rtt.value >= MAX_RTT_MS)) {
    return false;
  }

  for (const key of ['downMbps', 'upMbps'] as const) {
    const bandwidth = optionalNumber(record, key);
    if (
      bandwidth.present &&
      (bandwidth.value === null || bandwidth.value < MIN_BANDWIDTH_MBPS)
    ) {
      return false;
    }
  }

  return true;
}

/** Contributor-side GPU budget when the profile reports one. */
function gpuVramBudget(gpuJson: unknown): number | null {
  const record = asRecord(gpuJson);
  if (!record) {
    return null;
  }
  for (const key of [
    'vramAvailableMb',
    'vramTotalMb',
    'memoryAvailableMb',
    'memoryTotalMb',
    'memoryMb',
  ]) {
    const value = finiteNonNegative(record[key]);
    if (value !== null) {
      return value;
    }
  }
  return null;
}

async function loadLatestProfiles(
  workerIds: string[],
): Promise<Map<string, typeof hardwareProfiles.$inferSelect>> {
  const latest = new Map<string, typeof hardwareProfiles.$inferSelect>();
  if (workerIds.length === 0) {
    return latest;
  }
  const profiles = await db
    .select()
    .from(hardwareProfiles)
    .where(inArray(hardwareProfiles.workerId, workerIds))
    .orderBy(
      desc(hardwareProfiles.observedAt),
      desc(hardwareProfiles.id),
    );
  for (const profile of profiles) {
    if (!latest.has(profile.workerId)) {
      latest.set(profile.workerId, profile);
    }
  }
  return latest;
}

async function loadFailureCounts(
  workerIds: string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (workerIds.length === 0) {
    return counts;
  }
  const cutoff = new Date(Date.now() - FAILURE_WINDOW_MS);
  const rows = await db
    .select({
      workerId: jobAssignments.workerId,
      failures: sql<number>`count(*)::int`,
    })
    .from(jobAssignments)
    .innerJoin(
      inferenceJobs,
      eq(jobAssignments.jobId, inferenceJobs.id),
    )
    .where(
      and(
        eq(jobAssignments.status, 'FAILED'),
        inArray(jobAssignments.workerId, workerIds),
        sql`coalesce(${jobAssignments.releasedAt}, ${inferenceJobs.completedAt}, ${inferenceJobs.createdAt}) >= ${cutoff}`,
      ),
    )
    .groupBy(jobAssignments.workerId);
  for (const row of rows) {
    counts.set(row.workerId, Number(row.failures));
  }
  return counts;
}

function assertPlanRequest(planReq: PlanRequest): void {
  if (
    !planReq ||
    typeof planReq.modelKey !== 'string' ||
    planReq.modelKey.trim().length === 0
  ) {
    throw new TypeError('modelKey must be a non-empty string');
  }
  const vram = finiteNonNegative(planReq.requireVramMb);
  if (vram === null) {
    throw new TypeError('requireVramMb must be a finite non-negative number');
  }
  if (
    planReq.requireRamMb !== undefined &&
    finiteNonNegative(planReq.requireRamMb) === null
  ) {
    throw new TypeError('requireRamMb must be a finite non-negative number');
  }
}

/**
 * Applies every hard filter. Ordering is deterministic (worker UUID asc) so
 * repeated scheduler runs produce the same candidate list for a given state.
 */
export async function findEligibleWorkers(
  planReq: PlanRequest,
): Promise<WorkerRow[]> {
  assertPlanRequest(planReq);

  const candidates = await db
    .select({
      id: workers.id,
      status: workers.status,
      protocolVersion: workers.protocolVersion,
      regionCode: workers.regionCode,
      lastSeenAt: workers.lastSeenAt,
    })
    .from(workers)
    .where(
      and(
        eq(workers.status, 'active'),
        eq(workers.protocolVersion, PROTOCOL_VERSION),
        isNull(workers.revokedAt),
      ),
    );

  if (candidates.length === 0) {
    return [];
  }

  const candidateIds = candidates.map((candidate) => candidate.id);
  const [profiles, failures, redis] = await Promise.all([
    loadLatestProfiles(candidateIds),
    loadFailureCounts(candidateIds),
    getRedis(),
  ]);
  const heartbeats = new Map<string, HeartbeatSnapshot>();
  const samples = await Promise.all(
    candidateIds.map(async (workerId) => {
      const heartbeat = await readHeartbeat(redis, workerId);
      return [workerId, heartbeat] as const;
    }),
  );
  for (const [workerId, heartbeat] of samples) {
    if (heartbeat) {
      heartbeats.set(workerId, heartbeat);
    }
  }

  const requiredVram = planReq.requireVramMb * MEMORY_SAFETY_FACTOR;
  const requiredRam =
    (planReq.requireRamMb ?? 0) * MEMORY_SAFETY_FACTOR;
  const now = Date.now();
  const eligible: WorkerRow[] = [];

  for (const candidate of candidates) {
    if (!isProtocolCompatible(candidate.protocolVersion)) {
      continue;
    }
    const profile = profiles.get(candidate.id);
    if (!profile) {
      continue;
    }
    if (!matchesCapabilities(profile.backendCapabilities, planReq.modelKey)) {
      continue;
    }

    const heartbeat = heartbeats.get(candidate.id);
    if (!heartbeat) {
      continue;
    }
    const age = now - Date.parse(heartbeat.observedAt);
    if (
      !Number.isFinite(age) ||
      age >= HEARTBEAT_FRESH_MS ||
      age < -HEARTBEAT_FUTURE_SKEW_MS
    ) {
      continue;
    }

    const availableVram = finiteNonNegative(heartbeat.availableVramMb);
    const availableRam = finiteNonNegative(heartbeat.availableRamMb);
    if (availableVram === null || availableRam === null) {
      continue;
    }

    const vramBudget = Math.min(
      availableVram,
      gpuVramBudget(profile.gpuJson) ?? availableVram,
    );
    const profileRam = finiteNonNegative(profile.ramAvailableMb);
    const ramBudget =
      profileRam === null ? availableRam : Math.min(availableRam, profileRam);

    if (requiredVram > vramBudget || requiredRam > ramBudget) {
      continue;
    }
    if (!networkWithinLimits(profile.benchmarkJson)) {
      continue;
    }
    if ((failures.get(candidate.id) ?? 0) >= MAX_FAILURES_PER_WINDOW) {
      continue;
    }

    eligible.push({
      workerId: candidate.id,
      status: candidate.status,
      protocolVersion: candidate.protocolVersion,
      regionCode: candidate.regionCode,
      lastSeenAt: candidate.lastSeenAt,
      hardwareProfileId: profile.id,
      profileObservedAt: profile.observedAt,
      backendCapabilities: profile.backendCapabilities,
      benchmarkJson: profile.benchmarkJson,
      heartbeat,
      availableVramMb: availableVram,
      availableRamMb: availableRam,
      vramBudgetMb: vramBudget,
      ramBudgetMb: ramBudget,
    });
  }

  eligible.sort((left, right) =>
    left.workerId < right.workerId
      ? -1
      : left.workerId > right.workerId
        ? 1
        : 0,
  );
  return eligible;
}
