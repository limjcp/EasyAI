export type PublicComponentStatus = 'operational' | 'degraded' | 'unknown';

export type PublicStatusLevel = 'operational' | 'degraded' | 'unknown';

export interface PublicStatusModel {
  key: string;
  revision: string;
  status: string;
  activeWorkers: number;
  p50TtftMs?: number | null;
}

export interface PublicStatus {
  status: PublicStatusLevel;
  generatedAt: string;
  staleAfterSeconds: number;
  workers: {
    active: number;
    total: number;
  };
  models: PublicStatusModel[];
  jobs24h: number;
  tokens24h: number | null;
  /**
   * Median time to first token across all live models. Optional in the client
   * type so older fixtures without the field still validate; the live server
   * always sends it.
   */
  p50TtftMs?: number | null;
  components: {
    gateway: PublicComponentStatus;
    scheduler: PublicComponentStatus;
    workerNetwork: PublicComponentStatus;
  };
}

const STATUS_PATH = '/v1/public/status';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStatusLevel(value: unknown): value is PublicStatusLevel {
  return value === 'operational' || value === 'degraded' || value === 'unknown';
}

function isModel(value: unknown): value is PublicStatusModel {
  if (!isRecord(value)) return false;
  return (
    typeof value.key === 'string' &&
    typeof value.revision === 'string' &&
    typeof value.status === 'string' &&
    typeof value.activeWorkers === 'number' &&
    (value.p50TtftMs === undefined ||
      typeof value.p50TtftMs === 'number' ||
      value.p50TtftMs === null)
  );
}

function isPublicStatus(value: unknown): value is PublicStatus {
  if (!isRecord(value)) return false;

  const { workers, models, components } = value;

  return (
    isStatusLevel(value.status) &&
    typeof value.generatedAt === 'string' &&
    typeof value.staleAfterSeconds === 'number' &&
    isRecord(workers) &&
    typeof workers.active === 'number' &&
    typeof workers.total === 'number' &&
    Array.isArray(models) &&
    models.every(isModel) &&
    typeof value.jobs24h === 'number' &&
    (value.tokens24h === null || typeof value.tokens24h === 'number') &&
    (value.p50TtftMs === undefined ||
      value.p50TtftMs === null ||
      typeof value.p50TtftMs === 'number') &&
    isRecord(components) &&
    isStatusLevel(components.gateway) &&
    isStatusLevel(components.scheduler) &&
    isStatusLevel(components.workerNetwork)
  );
}

/**
 * Fetch the public status snapshot.
 *
 * Returns `null` for network failures, non-2xx responses, invalid JSON, and
 * payloads that do not match the public contract. Callers must render the
 * unavailable state rather than inventing values.
 */
export async function fetchPublicStatus(signal?: AbortSignal): Promise<PublicStatus | null> {
  try {
    const response = await fetch(STATUS_PATH, {
      signal,
      headers: { accept: 'application/json' },
    });

    if (!response.ok) return null;

    const payload: unknown = await response.json();
    return isPublicStatus(payload) ? payload : null;
  } catch {
    return null;
  }
}
