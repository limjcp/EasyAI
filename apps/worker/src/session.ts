import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { WorkerClient } from './client.js';
import type { WorkerConfig } from './config.js';

/**
 * Token-less sidecar restart (native worker app, R-1).
 *
 * The enroll token is single-use and must be discarded after the first run.
 * The control plane's `/v1/worker/session/refresh` route already exchanges a
 * rotating refresh token for a session, so the sidecar persists that refresh
 * token in an owner-only file next to the device key and replays it on the
 * next start:
 *
 * - `ENROLL_TOKEN` present  → unchanged: register, then persist the returned
 *   refresh token (and every later rotation);
 * - `ENROLL_TOKEN` absent   → read the stored refresh token and let
 *   `WorkerClient.resumeSession` (which reuses the normal refresh path)
 *   obtain a session. No enroll token is required or sent.
 *
 * The enroll token itself is never written anywhere.
 */

export const REFRESH_TOKEN_FILE_NAME = 'refresh-token';
/** Server accepts refresh tokens up to 4 KiB; anything larger is malformed. */
export const REFRESH_TOKEN_MAX_LENGTH = 4096;

export const RECOVERY_CODE_FILE_NAME = 'recovery-code';
export const RECOVERY_CODE_MAX_LENGTH = 128;

/** `<data dir>/refresh-token` — the data dir is the device key's directory. */
export function refreshTokenPath(deviceKeyPath: string): string {
  return path.join(path.dirname(deviceKeyPath), REFRESH_TOKEN_FILE_NAME);
}

/** `<data dir>/recovery-code` — a backup credential for a reinstall. */
export function recoveryCodePath(deviceKeyPath: string): string {
  return path.join(path.dirname(deviceKeyPath), RECOVERY_CODE_FILE_NAME);
}

export async function readStoredRecoveryCode(
  filePath: string,
): Promise<string | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') {
      return null;
    }
    throw error;
  }

  const code = raw.trim();
  if (code.length === 0 || code.length > RECOVERY_CODE_MAX_LENGTH) {
    throw new Error(
      `${RECOVERY_CODE_FILE_NAME} is empty or malformed; delete it and restore with your saved recovery code`,
    );
  }
  return code;
}

export async function writeStoredRecoveryCode(
  filePath: string,
  recoveryCode: string,
): Promise<void> {
  const code = recoveryCode.trim();
  if (code.length === 0 || code.length > RECOVERY_CODE_MAX_LENGTH) {
    throw new RangeError('recovery code must be between 1 and 128 characters');
  }

  await mkdir(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.tmp-${String(process.pid)}-${randomBytes(6).toString('hex')}`;
  try {
    await writeFile(temp, `${code}\n`, { encoding: 'utf8', mode: 0o600 });
    await rename(temp, filePath);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function readStoredRefreshToken(
  filePath: string,
): Promise<string | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') {
      return null;
    }
    throw error;
  }

  const token = raw.trim();
  if (token.length === 0 || token.length > REFRESH_TOKEN_MAX_LENGTH) {
    throw new Error(
      `${REFRESH_TOKEN_FILE_NAME} is empty or malformed; delete it and enroll this device again`,
    );
  }
  return token;
}

/**
 * Writes the refresh token atomically with owner-only permissions. On Windows
 * the mode bits are advisory (the account profile ACL is the real boundary);
 * on POSIX it is `0600`.
 */
export async function writeStoredRefreshToken(
  filePath: string,
  refreshToken: string,
): Promise<void> {
  const token = refreshToken.trim();
  if (token.length === 0 || token.length > REFRESH_TOKEN_MAX_LENGTH) {
    throw new RangeError('refresh token must be between 1 and 4096 characters');
  }

  await mkdir(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.tmp-${String(process.pid)}-${randomBytes(6).toString('hex')}`;
  try {
    await writeFile(temp, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
    await rename(temp, filePath);
  } finally {
    // A failed rename must not leave a second copy of the credential behind.
    await rm(temp, { force: true });
  }
}

/** The `onRefreshToken` hook a `WorkerClient` needs to persist rotations. */
export function refreshTokenWriter(
  deviceKeyPath: string,
): (refreshToken: string) => Promise<void> {
  const filePath = refreshTokenPath(deviceKeyPath);
  return (refreshToken) => writeStoredRefreshToken(filePath, refreshToken);
}

export interface SessionBootstrapResult {
  mode: 'enrolled' | 'resumed' | 'recovered';
  /** Present after a fresh enroll or recovery; refresh has no worker id. */
  workerId?: string;
}

export interface SessionBootstrapOptions {
  config: WorkerConfig;
  /** The same client the loop uses, so the refreshed session is reusable. */
  client: Pick<WorkerClient, 'register' | 'resumeSession' | 'recover'>;
  /** Injectable for tests; defaults next to the device key. */
  storePath?: string;
  /** Injectable for tests; defaults next to the device key. */
  recoveryStorePath?: string;
}

/**
 * Establishes the control-plane session before the loop starts. This is the
 * only branch between enroll and refresh; the loop itself is unchanged.
 */
export async function establishSession(
  options: SessionBootstrapOptions,
): Promise<SessionBootstrapResult> {
  const storePath =
    options.storePath ?? refreshTokenPath(options.config.deviceKeyPath);
  const recoveryStorePath =
    options.recoveryStorePath ??
    recoveryCodePath(options.config.deviceKeyPath);

  const recoveryCode = options.config.recoveryCode?.trim();
  if (recoveryCode !== undefined && recoveryCode.length > 0) {
    const recovered = await options.client.recover(recoveryCode);
    await writeStoredRefreshToken(storePath, recovered.refreshToken);
    await writeStoredRecoveryCode(recoveryStorePath, recoveryCode);
    return { mode: 'recovered', workerId: recovered.workerId };
  }

  const enrollToken = options.config.enrollToken?.trim();
  if (enrollToken !== undefined && enrollToken.length > 0) {
    const registered = await options.client.register();
    // Persist before returning: the enroll token is discarded by the caller
    // after this point, so this write is what makes the next start possible.
    await writeStoredRefreshToken(storePath, registered.refreshToken);
    if (
      registered.recoveryCode !== undefined &&
      registered.recoveryCode.length > 0
    ) {
      await writeStoredRecoveryCode(recoveryStorePath, registered.recoveryCode);
    }
    return { mode: 'enrolled', workerId: registered.workerId };
  }

  const stored = await readStoredRefreshToken(storePath);
  if (stored === null) {
    // A reinstall keeps `recovery-code` even though the uninstaller removes
    // the live credentials. If the code survived, recover the same worker
    // automatically instead of silently starting a second wallet.
    const savedRecoveryCode = await readStoredRecoveryCode(recoveryStorePath);
    if (savedRecoveryCode !== null) {
      const recovered = await options.client.recover(savedRecoveryCode);
      await writeStoredRefreshToken(storePath, recovered.refreshToken);
      await writeStoredRecoveryCode(recoveryStorePath, savedRecoveryCode);
      return { mode: 'recovered', workerId: recovered.workerId };
    }
    throw new Error(
      'ENROLL_TOKEN or RECOVERY_CODE is required for the first run: no saved device session exists. Paste an enrollment token or your saved recovery code in the KONX Worker app.',
    );
  }

  try {
    await options.client.resumeSession(stored);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown error';
    throw new Error(
      `the saved device session could not be resumed: ${message}; restore with your saved recovery code or paste a new enrollment token in the KONX Worker app`,
      { cause: error },
    );
  }

  return { mode: 'resumed' };
}
