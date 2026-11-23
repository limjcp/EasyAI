import {
  API_KEY_SECRET_PREFIX,
  generateApiKeySecret,
  hashApiKeySecret,
} from '../auth/keys.js';
import { workerRecoveryCodes } from '../db/schema.js';
import type { WorkerEnrollTransaction } from './enrollTokens.js';

/** Recovery-code namespace: `krc_` + 32 base62 characters. */
export const WORKER_RECOVERY_CODE_PREFIX = 'krc_';
/** Persisted/displayed prefix: `krc_` + 8 characters. */
export const WORKER_RECOVERY_CODE_DISPLAY_PREFIX_LENGTH = 12;
export const WORKER_RECOVERY_CODE_MAX_LENGTH = 128;

const WORKER_RECOVERY_CODE_PATTERN = /^krc_[0-9A-Za-z]{32}$/;

export interface IssuedWorkerRecoveryCode {
  /** Full code. Returned once and written to the worker's data directory. */
  code: string;
  prefix: string;
}

export function isWorkerRecoveryCode(value: string): boolean {
  return WORKER_RECOVERY_CODE_PATTERN.test(value.trim());
}

/** Peppered SHA-256; the raw recovery code is never stored. */
export function hashWorkerRecoveryCode(code: string): string {
  return hashApiKeySecret(code.trim());
}

/**
 * Creates one recovery code for a freshly inserted worker inside the caller's
 * registration transaction. The plaintext is returned to the caller only.
 */
export async function createWorkerRecoveryCode(
  tx: WorkerEnrollTransaction,
  workerId: string,
): Promise<IssuedWorkerRecoveryCode> {
  const suffix = generateApiKeySecret().slice(API_KEY_SECRET_PREFIX.length);
  const code = `${WORKER_RECOVERY_CODE_PREFIX}${suffix}`;
  const prefix = code.slice(0, WORKER_RECOVERY_CODE_DISPLAY_PREFIX_LENGTH);

  await tx.insert(workerRecoveryCodes).values({
    workerId,
    codeHash: hashWorkerRecoveryCode(code),
    codePrefix: prefix,
  });

  return { code, prefix };
}
