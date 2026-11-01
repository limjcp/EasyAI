import { randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify, type JWTPayload } from 'jose';
import { config } from '../config.js';

/** Worker session token lifetime (control-plane design: 15 minutes). */
export const SESSION_TOKEN_TTL_SECONDS = 15 * 60;
/** Task-scoped token lifetime (control-plane design: 5 minutes). */
export const TASK_TOKEN_TTL_SECONDS = 5 * 60;
/** Rotating refresh token lifetime (control-plane design: 24 hours). */
export const REFRESH_TOKEN_TTL_SECONDS = 24 * 60 * 60;

const jwtSecret = new TextEncoder().encode(config.WORKER_JWT_SECRET);

export interface WorkerSessionPayload extends JWTPayload {
  /** Worker id (`workers.id`). */
  wid: string;
  /** Open `worker_sessions.id`, when the token was minted with one. */
  sid?: string;
}

export interface WorkerRefreshPayload extends JWTPayload {
  /** Worker id (`workers.id`). */
  wid: string;
  /** `worker_sessions.id` this refresh token is bound to. */
  sid?: string;
}

export interface TaskTokenPayload extends JWTPayload {
  job_id: string;
  plan_id: string;
  stage_index: number;
}

const DURATION_PATTERN = /^(-?\d+(?:\.\d+)?)\s*(s|m|h|d|w)?$/i;
const UNIT_SECONDS: Record<string, number> = {
  s: 1,
  m: 60,
  h: 60 * 60,
  d: 24 * 60 * 60,
  w: 7 * 24 * 60 * 60,
};

/** Parses `5m` / `-10s` / `300` into seconds. Throws on malformed input. */
function parseDuration(value: string | number): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('expiresIn must be a finite number of seconds');
    }
    return Math.trunc(value);
  }

  const match = DURATION_PATTERN.exec(value.trim());
  if (!match) {
    throw new TypeError(`Invalid expiresIn duration: ${value}`);
  }
  const amount = Number(match[1]);
  const unit = (match[2] ?? 's').toLowerCase();
  return Math.trunc(amount * UNIT_SECONDS[unit]!);
}

function epochSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function isExpiredError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    if ((error as { code?: unknown }).code === 'ERR_JWT_EXPIRED') {
      return true;
    }
  }
  return error instanceof Error && /expired/i.test(error.message);
}

/**
 * Mints a 15-minute HS256 worker session token. `wid` identifies the worker;
 * `sub` is set to the same value for interoperability with standard JWT
 * tools. `sessionId` binds the token to an open `worker_sessions` row.
 */
export async function mintSessionToken(
  workerId: string,
  sessionId?: string,
): Promise<string> {
  const issuedAt = epochSeconds();
  return new SignJWT({
    wid: workerId,
    typ: 'worker_session',
    ...(sessionId ? { sid: sessionId } : {}),
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(workerId)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + SESSION_TOKEN_TTL_SECONDS)
    .sign(jwtSecret);
}

/**
 * Mints a 24-hour HS256 refresh token (`typ=worker_refresh`). Refresh tokens
 * are only accepted by `/v1/worker/session/refresh`, never as session tokens.
 */
export async function mintRefreshToken(
  workerId: string,
  sessionId?: string,
): Promise<string> {
  const issuedAt = epochSeconds();
  return new SignJWT({
    wid: workerId,
    typ: 'worker_refresh',
    // Rotating refresh tokens must differ even when minted in the same second.
    jti: randomUUID(),
    ...(sessionId ? { sid: sessionId } : {}),
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(workerId)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + REFRESH_TOKEN_TTL_SECONDS)
    .sign(jwtSecret);
}

/**
 * Mints a short-lived (default 5 minute) HS256 task token carrying
 * `job_id`, `plan_id`, and `stage_index` claims for executor/gateway checks.
 */
export async function mintTaskToken(
  jobId: string,
  planId: string,
  stageIndex: number,
  expiresIn: string | number = '5m',
): Promise<string> {
  const issuedAt = epochSeconds();
  return new SignJWT({
    job_id: jobId,
    plan_id: planId,
    stage_index: stageIndex,
    typ: 'task',
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + parseDuration(expiresIn))
    .sign(jwtSecret);
}

/**
 * Verifies a worker session token. Expired tokens reject with a message
 * matching `/expired/i`; malformed tokens, task tokens, and refresh tokens
 * reject with `/invalid/i`.
 */
export async function verifySessionToken(
  token: string,
): Promise<WorkerSessionPayload> {
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, jwtSecret, {
      algorithms: ['HS256'],
    }));
  } catch (error) {
    if (isExpiredError(error)) {
      throw new Error('Session token expired', { cause: error });
    }
    throw new Error('Invalid session token', { cause: error });
  }

  if (
    typeof payload.wid !== 'string' ||
    payload.wid.length === 0 ||
    payload.typ !== 'worker_session'
  ) {
    throw new Error('Invalid session token payload');
  }
  if (payload.sid !== undefined && typeof payload.sid !== 'string') {
    throw new Error('Invalid session token payload');
  }
  return payload as WorkerSessionPayload;
}

/**
 * Verifies a refresh token (`typ=worker_refresh`). Session and task tokens
 * are rejected so refresh cannot be performed with a stolen session token.
 */
export async function verifyRefreshToken(
  token: string,
): Promise<WorkerRefreshPayload> {
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, jwtSecret, {
      algorithms: ['HS256'],
    }));
  } catch (error) {
    if (isExpiredError(error)) {
      throw new Error('Refresh token expired', { cause: error });
    }
    throw new Error('Invalid refresh token', { cause: error });
  }

  if (
    typeof payload.wid !== 'string' ||
    payload.wid.length === 0 ||
    payload.typ !== 'worker_refresh'
  ) {
    throw new Error('Invalid refresh token payload');
  }
  if (payload.sid !== undefined && typeof payload.sid !== 'string') {
    throw new Error('Invalid refresh token payload');
  }
  return payload as WorkerRefreshPayload;
}

/**
 * Verifies a task token and its task-scoped claims. Expired tokens reject with
 * a message matching `/expired/i`.
 */
export async function verifyTaskToken(
  token: string,
): Promise<TaskTokenPayload> {
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, jwtSecret, {
      algorithms: ['HS256'],
    }));
  } catch (error) {
    if (isExpiredError(error)) {
      throw new Error('Task token expired', { cause: error });
    }
    throw new Error('Invalid task token', { cause: error });
  }

  if (
    payload.typ !== 'task' ||
    typeof payload.job_id !== 'string' ||
    typeof payload.plan_id !== 'string' ||
    typeof payload.stage_index !== 'number' ||
    !Number.isInteger(payload.stage_index)
  ) {
    throw new Error('Invalid task token payload');
  }
  return payload as TaskTokenPayload;
}
