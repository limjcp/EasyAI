/**
 * Deterministic verification sampling (trust-verification slice, C1).
 *
 * The sample decision must be stable for a job id so that retries, replays and
 * multiple control-plane instances agree; it is derived from the SHA-256 of the
 * id, never from `Math.random` and never persisted.
 */

import { createHash } from 'node:crypto';

/** Production sample rate used when `VERIFICATION_SAMPLE_RATE` is unset. */
export const DEFAULT_VERIFICATION_SAMPLE_RATE = 0.01;

/**
 * True when `jobId` falls in the first `rate` fraction of the 32-bit hash
 * space. `rate <= 0` never samples and `rate >= 1` always samples, so a pinned
 * test environment is exact rather than probabilistic.
 */
export function isSampled(jobId: string, rate: number): boolean {
  if (rate <= 0) {
    return false;
  }
  if (rate >= 1) {
    return true;
  }
  const bucket =
    createHash('sha256').update(jobId).digest().readUInt32BE(0) / 2 ** 32;
  return bucket < rate;
}

/**
 * Reads `VERIFICATION_SAMPLE_RATE` on every call so operators and tests can
 * change it without a restart. Missing, empty or unparseable values fall back
 * to the 1% default; numeric values (including infinities) are clamped to
 * `[0, 1]`.
 */
export function verificationSampleRate(): number {
  const raw = process.env.VERIFICATION_SAMPLE_RATE;
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_VERIFICATION_SAMPLE_RATE;
  }
  const parsed = Number(raw);
  if (Number.isNaN(parsed)) {
    return DEFAULT_VERIFICATION_SAMPLE_RATE;
  }
  return Math.min(1, Math.max(0, parsed));
}
