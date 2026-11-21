import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

/**
 * Sidecar status endpoint + local policy pre-check (native worker app, Task 3).
 *
 * The desktop core (Task 4) supervises this process and needs two things that
 * must not require the control plane: a liveness/activity snapshot it can poll
 * over loopback, and a local veto over assignments. Both live here so the
 * worker loop only has to push reports and ask one pure question.
 *
 * Status server rules:
 * - binds `127.0.0.1` only and takes an ephemeral port (never exposed to the
 *   LAN; the launch token is the only credential);
 * - `GET /status` serves the latest `report()` payload;
 * - `POST /revoke` asks the worker client to retire this device
 *   (`/v1/worker/revoke-self`) and answers 503 without calling the server when
 *   no session exists yet;
 * - the bearer token is compared in constant time to the launch token;
 * - no token means 401 and no data; every other path/method is refused;
 * - no persistence: the payload is process memory and dies with the process.
 */

const LOOPBACK_ADDRESS = '127.0.0.1';
const BEARER_PATTERN = /^Bearer\s+(\S+)$/i;

/**
 * States the sidecar reports. `IDLE`/`EXECUTING` are produced by the loop in
 * `index.ts`; `RESERVED`/`LOADING` are reserved for the desktop core's future
 * state machine (design §5.6) and are accepted on the wire without forcing a
 * worker-loop change.
 */
export type SidecarState = 'IDLE' | 'RESERVED' | 'LOADING' | 'EXECUTING';

/** One credit-ledger entry in the contributor wallet view. */
export type WalletEvent = {
  id: string;
  kind: 'job_reward' | 'uptime_bonus';
  amountUnits: number;
  jobId?: string;
  modelKey?: string;
  createdAt: string;
};

/**
 * Read-only contributor wallet snapshot (`GET /v1/worker/wallet`).
 * Internal credits only: non-spendable and beta by definition; there is no
 * transfer, spend, or cash-out path and none is ever added here.
 */
export type WalletSnapshot = {
  currency: 'credits';
  spendable: false;
  beta: true;
  balanceUnits: number;
  todayEarnedUnits: number;
  lifetimeEarnedUnits: number;
  recent: WalletEvent[];
};

/** Latest snapshot served on `GET /status`. Optional fields are omitted. */
export interface SidecarStatus {
  state: SidecarState;
  jobId?: string;
  model?: string;
  jobsCompleted: number;
  tokensProduced: number;
  uptimeMs: number;
  wallet?: WalletSnapshot;
}

/** Handle returned by `startStatusServer`. */
export interface StatusServer {
  /** Ephemeral loopback port the core reads from the stdout port line. */
  readonly port: number;
  /** Replaces the served snapshot; never throws, never persists. */
  report(status: SidecarStatus): void;
  /** Stops listening and drops every open connection (idempotent). */
  close(): Promise<void>;
}

/**
 * The sidecar's revoke capability. `WorkerClient` satisfies it structurally;
 * tests inject a stub. `hasSession` is a plain flag so the route can answer
 * 503 without ever touching the control plane.
 */
export interface RevokeHandler {
  readonly hasSession: boolean;
  revokeSelf(): Promise<void>;
}

export interface StatusServerOptions {
  /** Absent on a bare CLI run; `POST /revoke` then answers 503. */
  revoke?: RevokeHandler;
}

const INITIAL_STATUS: SidecarStatus = {
  state: 'IDLE',
  jobsCompleted: 0,
  tokensProduced: 0,
  uptimeMs: 0,
};

/**
 * Constant-time token comparison. Both sides are hashed first so the compare
 * never leaks the token length through `timingSafeEqual`'s equal-length
 * precondition.
 */
function tokenMatches(expected: string, presented: string | null): boolean {
  if (presented === null) {
    return false;
  }
  const expectedDigest = createHash('sha256').update(expected).digest();
  const presentedDigest = createHash('sha256').update(presented).digest();
  return timingSafeEqual(expectedDigest, presentedDigest);
}

function bearerToken(header: string | undefined): string | null {
  if (typeof header !== 'string') {
    return null;
  }
  return BEARER_PATTERN.exec(header.trim())?.[1] ?? null;
}

function snapshot(status: SidecarStatus): SidecarStatus {
  return {
    state: status.state,
    ...(status.jobId === undefined ? {} : { jobId: status.jobId }),
    ...(status.model === undefined ? {} : { model: status.model }),
    jobsCompleted: status.jobsCompleted,
    tokensProduced: status.tokensProduced,
    uptimeMs: status.uptimeMs,
    ...(status.wallet === undefined ? {} : { wallet: status.wallet }),
  };
}

/**
 * Starts the loopback status server. Rejects when the listener cannot bind or
 * the token is empty: a status endpoint with no credential is never served.
 */
export async function startStatusServer(
  token: string,
  options: StatusServerOptions = {},
): Promise<StatusServer> {
  if (token.length === 0) {
    throw new Error('status server token must not be empty');
  }

  let latest: SidecarStatus = snapshot(INITIAL_STATUS);
  let closed = false;

  const server = createServer((request, response) => {
    const pathname = new URL(
      request.url ?? '/',
      `http://${LOOPBACK_ADDRESS}`,
    ).pathname;

    if (pathname !== '/status' && pathname !== '/revoke') {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { code: 'NOT_FOUND' } }));
      return;
    }

    if (pathname === '/status' && request.method !== 'GET') {
      response.writeHead(405, {
        'content-type': 'application/json',
        allow: 'GET',
      });
      response.end(JSON.stringify({ error: { code: 'METHOD_NOT_ALLOWED' } }));
      return;
    }
    if (pathname === '/revoke' && request.method !== 'POST') {
      response.writeHead(405, {
        'content-type': 'application/json',
        allow: 'POST',
      });
      response.end(JSON.stringify({ error: { code: 'METHOD_NOT_ALLOWED' } }));
      return;
    }
    if (!tokenMatches(token, bearerToken(request.headers.authorization))) {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { code: 'UNAUTHORIZED' } }));
      return;
    }

    if (pathname === '/status') {
      response.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      response.end(JSON.stringify(latest));
      return;
    }

    const revoke = options.revoke;
    if (revoke === undefined || !revoke.hasSession) {
      // No session means there is nothing the control plane could revoke yet;
      // answer locally and make no server call.
      response.writeHead(503, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { code: 'NO_SESSION' } }));
      return;
    }

    void revoke.revokeSelf().then(
      () => {
        response.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        response.end(JSON.stringify({ ok: true }));
      },
      () => {
        response.writeHead(502, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { code: 'REVOKE_FAILED' } }));
      },
    );
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, LOOPBACK_ADDRESS);
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error('status server did not receive a TCP port');
  }

  return {
    port: address.port,
    report(status: SidecarStatus): void {
      if (closed) {
        return;
      }
      latest = snapshot(status);
    },
    async close(): Promise<void> {
      if (closed) {
        return;
      }
      closed = true;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // Node's close() waits for keep-alive sockets; the desktop core may
        // hold one open between polls, so cut them explicitly.
        server.closeAllConnections();
      });
    },
  };
}

/**
 * The assignment fields the local policy can veto. `model` and
 * `estimatedVramMb` are optional because the current poll view does not carry
 * them yet; when absent the control plane's own filters remain authoritative.
 */
export interface PolicyAssignment {
  assignmentId: string;
  /** Model key the assignment would run, when known. */
  model?: string;
  /** Estimated VRAM the assignment needs, in MiB, when known. */
  estimatedVramMb?: number;
}

/** The config slice local policy depends on (`WorkerConfig` satisfies it). */
export interface PolicyConfig {
  modelKeys?: readonly string[];
  vramMb?: number;
}

/**
 * Local veto, applied before `accept` so an over-limit assignment is rejected
 * without ever reaching this machine's resources (spec §5.4: the server never
 * overrides local limits).
 *
 * - Model allow-list: when the operator declared one, a known model outside it
 *   is refused. An unknown model is left to the scheduler's fail-closed
 *   inventory check.
 * - VRAM: when the operator declared a budget (`vramMb > 0`), a known estimate
 *   above it is refused. `vramMb === 0` means "not declared", not "zero MiB".
 */
export function isAssignmentWithinPolicy(
  config: PolicyConfig,
  assignment: PolicyAssignment,
): boolean {
  const allowList = config.modelKeys ?? [];
  if (
    allowList.length > 0 &&
    assignment.model !== undefined &&
    !allowList.includes(assignment.model)
  ) {
    return false;
  }

  const budgetMb = config.vramMb ?? 0;
  const estimateMb = assignment.estimatedVramMb;
  if (
    budgetMb > 0 &&
    typeof estimateMb === 'number' &&
    Number.isFinite(estimateMb) &&
    estimateMb > budgetMb
  ) {
    return false;
  }

  return true;
}
