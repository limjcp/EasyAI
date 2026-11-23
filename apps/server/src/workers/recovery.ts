import { and, eq, isNull } from 'drizzle-orm';
import { mintRefreshToken, mintSessionToken } from '../auth/workerAuth.js';
import { ensureWorkerCreditAccount } from '../credits/workerCredits.js';
import { db } from '../db/client.js';
import { workerRecoveryCodes, workerSessions, workers } from '../db/schema.js';
import {
  WorkerRegistryError,
  type RegisteredWorker,
} from './registry.js';
import {
  hashWorkerRecoveryCode,
  isWorkerRecoveryCode,
  WORKER_RECOVERY_CODE_MAX_LENGTH,
} from './recoveryCodes.js';

export interface RecoverWorkerInput {
  recoveryCode: string;
  devicePublicKey: string;
}

/**
 * Rebinds an existing worker (and therefore its credit wallet) to a new
 * install. The old device key is replaced, every open session is closed so
 * old refresh tokens fail, and a fresh session is issued. The recovery code
 * itself remains valid until a future rotation feature revokes it.
 */
export async function recoverWorker(
  input: RecoverWorkerInput,
): Promise<RegisteredWorker> {
  const code = input.recoveryCode.trim();
  if (
    code.length === 0 ||
    code.length > WORKER_RECOVERY_CODE_MAX_LENGTH ||
    !isWorkerRecoveryCode(code)
  ) {
    throw new WorkerRegistryError(
      401,
      'INVALID_RECOVERY_CODE',
      'recovery code is missing or invalid',
    );
  }

  const codeHash = hashWorkerRecoveryCode(code);
  const { workerId, sessionId } = await db.transaction(async (tx) => {
    const [record] = await tx
      .select()
      .from(workerRecoveryCodes)
      .where(
        and(
          eq(workerRecoveryCodes.codeHash, codeHash),
          isNull(workerRecoveryCodes.revokedAt),
        ),
      )
      .limit(1)
      .for('update');
    if (!record) {
      throw new WorkerRegistryError(
        401,
        'INVALID_RECOVERY_CODE',
        'recovery code is missing or invalid',
      );
    }

    const [worker] = await tx
      .select()
      .from(workers)
      .where(eq(workers.id, record.workerId))
      .limit(1)
      .for('update');
    if (!worker || worker.revokedAt !== null || worker.status === 'revoked') {
      throw new WorkerRegistryError(
        401,
        'INVALID_RECOVERY_CODE',
        'recovery code is missing or invalid',
      );
    }

    const now = new Date();
    // Close every previous session before opening the new one. A captured
    // refresh token can no longer be exchanged; an already-minted 15-minute
    // session JWT expires on its own.
    await tx
      .update(workerSessions)
      .set({
        endedAt: now,
        disconnectReason: 'recovered_on_new_device',
      })
      .where(
        and(
          eq(workerSessions.workerId, worker.id),
          isNull(workerSessions.endedAt),
        ),
      );

    const [session] = await tx
      .insert(workerSessions)
      .values({ workerId: worker.id, clientIpPrefix: null })
      .returning({ id: workerSessions.id });
    if (!session) {
      throw new WorkerRegistryError(500, 'INTERNAL', 'session insert failed');
    }

    await tx
      .update(workers)
      .set({
        devicePublicKey: Buffer.from(input.devicePublicKey, 'utf8'),
        status: 'active',
        lastSeenAt: null,
        revokedAt: null,
      })
      .where(eq(workers.id, worker.id));

    // Existing workers should already have this account; the call is
    // idempotent and covers a wallet created before the credits release.
    await ensureWorkerCreditAccount(tx, worker.id);

    await tx
      .update(workerRecoveryCodes)
      .set({ lastUsedAt: now })
      .where(eq(workerRecoveryCodes.id, record.id));

    return { workerId: worker.id, sessionId: session.id };
  });

  return {
    workerId,
    sessionToken: await mintSessionToken(workerId, sessionId),
    refreshToken: await mintRefreshToken(workerId, sessionId),
  };
}
