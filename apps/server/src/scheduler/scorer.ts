/**
 * Deterministic whole-pipeline cost scorer (SCHEDULER_DESIGN §5).
 *
 * Hard eligibility filters run before this function; a weighted score must
 * never compensate for an ineligible worker. Cost is additive so a balanced
 * group naturally beats a fast worker with a slow neighbour.
 */

export interface PlanScoreInput {
  /** Predicted compute seconds per stage. */
  compute: number[];
  /** Predicted inter-stage transfer seconds (normally stages - 1 entries). */
  transfer: number[];
  /** Count of unreliable peers on the path. */
  unreliable: number;
  /** Count of relay hops / relayed links on the path. */
  relay: number;
}

export interface ScoreBreakdown {
  computeSeconds: number;
  transferSeconds: number;
  queueSeconds: number;
  unreliablePenalty: number;
  relayPenalty: number;
}

export interface PlanScore {
  cost: number;
  breakdown: ScoreBreakdown;
}

export const UNRELIABLE_PENALTY_SECONDS = 30;
export const RELAY_PENALTY_SECONDS = 60;

function sumSeconds(values: number[], label: string): number {
  if (!Array.isArray(values)) {
    throw new TypeError(`${label} must be an array`);
  }
  let total = 0;
  for (const value of values) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new TypeError(`${label} must contain only finite non-negative numbers`);
    }
    total += value;
  }
  return total;
}

function penalty(count: number, label: string, weight: number): number {
  if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) {
    throw new TypeError(`${label} must be a finite non-negative number`);
  }
  return weight * count;
}

export function scorePlan(input: PlanScoreInput): PlanScore {
  const computeSeconds = sumSeconds(input.compute, 'compute');
  const transferSeconds = sumSeconds(input.transfer, 'transfer');
  // Queueing is measured later; the deterministic MVP scores it as zero.
  const queueSeconds = 0;
  const unreliablePenalty = penalty(
    input.unreliable,
    'unreliable',
    UNRELIABLE_PENALTY_SECONDS,
  );
  const relayPenalty = penalty(input.relay, 'relay', RELAY_PENALTY_SECONDS);

  const breakdown: ScoreBreakdown = {
    computeSeconds,
    transferSeconds,
    queueSeconds,
    unreliablePenalty,
    relayPenalty,
  };

  return {
    cost:
      computeSeconds +
      transferSeconds +
      queueSeconds +
      unreliablePenalty +
      relayPenalty,
    breakdown,
  };
}
