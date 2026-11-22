import { createHash, timingSafeEqual } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';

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
 * - `POST /chat` proxies one free worker-chat completion (`worker-chat` design,
 *   Task 2). The browser never sees the worker session: the desktop core holds
 *   the launch token and the sidecar holds the session token. No session means
 *   503 `NO_SESSION` before any server call; prompt and reply text are never
 *   logged;
 * - the bearer token is compared in constant time to the launch token;
 * - no token means 401 and no data; every other path/method is refused;
 * - no persistence: the payload is process memory and dies with the process.
 */

const LOOPBACK_ADDRESS = '127.0.0.1';
const BEARER_PATTERN = /^Bearer\s+(\S+)$/i;
/** Request cap for `POST /chat`; a chat history is small and bounded. */
export const CHAT_BODY_LIMIT_BYTES = 64 * 1024;
/** Mirrors the server contract (1–32 messages) so oversized input fails fast. */
const CHAT_MAX_MESSAGES = 32;
/** Mirrors the server's per-message content cap. */
const CHAT_MAX_CONTENT_CHARS = 8_000;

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

/** One turn of the in-memory chat transcript. No system role in v1. */
export interface WorkerChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * The sidecar's answer to `POST /chat`: the assistant text plus the worker's
 * remaining daily allowance. Nothing else from the upstream body is forwarded.
 */
export interface WorkerChatResult {
  output: string;
  remaining: number;
  limit: number;
}

/**
 * The sidecar's chat proxy capability. `WorkerClient` satisfies it
 * structurally; tests inject a stub. `hasSession` is a live flag so the route
 * answers 503 `NO_SESSION` without a server call (and without a thrown error
 * that could be mistaken for a proxy failure).
 */
export interface ChatHandler {
  readonly hasSession: boolean;
  chat(messages: WorkerChatMessage[]): Promise<WorkerChatResult>;
}

export interface StatusServerOptions {
  /** Absent on a bare CLI run; `POST /revoke` then answers 503. */
  revoke?: RevokeHandler;
  /** Absent on a bare CLI run; `POST /chat` then answers 503 `NO_SESSION`. */
  chat?: ChatHandler;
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

/** Narrow JSON object view; mirrors the client's local helper. */
function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function replyJson(
  response: ServerResponse,
  statusCode: number,
  body: unknown,
): void {
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(JSON.stringify(body));
}

class ChatBodyTooLarge extends Error {}

/**
 * Reads at most `limit` bytes. The stream is drained after the cap so the
 * client still receives an answer instead of a reset mid-request.
 */
async function readBoundedBody(
  request: IncomingMessage,
  limit: number,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    request.on('data', (chunk: Buffer) => {
      if (tooLarge) {
        return;
      }
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (tooLarge) {
        reject(new ChatBodyTooLarge('chat request body exceeds the cap'));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
    request.on('error', (error) => {
      reject(error);
    });
  });
}

/**
 * Validates the chat body. Mirrors the server's 1–32 messages / 1–8,000 chars
 * rules so malformed input is refused locally. Message text never leaves this
 * function: validation errors carry no payload.
 */
function parseChatMessages(body: Buffer): WorkerChatMessage[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    throw new Error('chat body is not valid JSON');
  }
  const record = asRecord(parsed);
  if (record === null || !Array.isArray(record.messages)) {
    throw new Error('chat body is missing messages');
  }
  if (
    record.messages.length === 0 ||
    record.messages.length > CHAT_MAX_MESSAGES
  ) {
    throw new Error('chat body has an invalid message count');
  }
  return record.messages.map((entry) => {
    const message = asRecord(entry);
    const role = message?.role;
    const content = message?.content;
    if (role !== 'user' && role !== 'assistant') {
      throw new Error('chat body has an invalid role');
    }
    if (
      typeof content !== 'string' ||
      content.length === 0 ||
      content.length > CHAT_MAX_CONTENT_CHARS
    ) {
      throw new Error('chat body has invalid content');
    }
    return { role, content };
  });
}

/** Upstream codes the sidecar may safely forward verbatim. */
const SAFE_CHAT_CODES = new Set([
  'NO_SESSION',
  'NO_CAPACITY',
  'WORKER_NOT_ONLINE',
  'WORKER_CHAT_UNAVAILABLE',
  'WORKER_CHAT_LIMIT_REACHED',
  'EMPTY_RESPONSE',
  'STAGE_TIMEOUT',
]);

function safeChatCode(value: unknown): string | null {
  if (typeof value !== 'string' || !/^[A-Z0-9_]{1,64}$/.test(value)) {
    return null;
  }
  return SAFE_CHAT_CODES.has(value) ? value : null;
}

/**
 * The control plane's `{error:{message}}` is human copy, never prompt/token
 * text. It is length-capped and control-character-free before crossing the
 * loopback so the webview can show it as text without a surprise payload.
 */
function safeChatMessage(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 300) {
    return null;
  }
  return [...trimmed].some((character) => character.charCodeAt(0) < 0x20)
    ? null
    : trimmed;
}

/**
 * Maps a proxy failure to a local status/code/message. The Chat tab needs the
 * upstream distinction: a spent daily allowance (429), no capacity / offline
 * worker (503), or a slow reply (504) each get honest copy. Only a malformed
 * or unrecognised failure collapses into 502 `CHAT_FAILED`.
 *
 * No request or reply text is ever forwarded: only the server's own error
 * sentence, when it has one.
 */
function mapChatFailure(error: unknown): {
  statusCode: number;
  code: string;
  message: string;
} {
  const record = asRecord(error);
  const statusCode =
    typeof record?.statusCode === 'number' ? record.statusCode : 0;
  const upstream = safeChatCode(record?.code);
  const upstreamMessage = safeChatMessage(record?.upstreamMessage);
  const withMessage = (code: string, fallback: string) => ({
    statusCode,
    code,
    message: upstreamMessage ?? fallback,
  });

  switch (statusCode) {
    case 401:
      return withMessage(
        'UNAUTHORIZED',
        "This worker's session is not valid. Restart the worker and try again.",
      );
    case 403:
      return withMessage(
        'WORKER_NOT_ACTIVE',
        'This worker is not active on the network. Start contributing, then try again.',
      );
    case 429:
      return withMessage(
        upstream ?? 'WORKER_CHAT_LIMIT_REACHED',
        "Today's free messages are used up. It resets at midnight UTC.",
      );
    case 400:
    case 413:
      return {
        statusCode: 400,
        code: 'VALIDATION_FAILED',
        message:
          upstreamMessage ??
          'That message could not be sent. Start a new chat and try again.',
      };
    case 502:
      return withMessage(
        upstream ?? 'CHAT_FAILED',
        'The reply failed. Try again in a moment.',
      );
    case 503:
      return withMessage(
        upstream ?? 'WORKER_CHAT_UNAVAILABLE',
        'Free chat is not available right now. Try again in a moment.',
      );
    case 504:
      return withMessage(
        upstream ?? 'STAGE_TIMEOUT',
        'The reply took too long. Try again in a moment.',
      );
    default:
      return {
        statusCode: 502,
        code: 'CHAT_FAILED',
        message: 'The reply failed. Try again in a moment.',
      };
  }
}

async function handleChatRequest(
  request: IncomingMessage,
  response: ServerResponse,
  handler: ChatHandler | undefined,
): Promise<void> {
  // No handler on a bare CLI run, and no session before enrollment/resume:
  // both are local answers. Never call the server in this state.
  if (handler === undefined || !handler.hasSession) {
    replyJson(response, 503, {
      error: { code: 'NO_SESSION', message: 'Start the worker first.' },
    });
    return;
  }

  let body: Buffer;
  try {
    body = await readBoundedBody(request, CHAT_BODY_LIMIT_BYTES);
  } catch (error) {
    const tooLarge = error instanceof ChatBodyTooLarge;
    replyJson(response, tooLarge ? 413 : 400, {
      error: {
        code: tooLarge ? 'PAYLOAD_TOO_LARGE' : 'VALIDATION_FAILED',
        message: tooLarge
          ? 'That conversation is too long. Start a new chat.'
          : 'That request could not be read. Try again.',
      },
    });
    return;
  }

  let messages: WorkerChatMessage[];
  try {
    messages = parseChatMessages(body);
  } catch {
    replyJson(response, 400, {
      error: {
        code: 'VALIDATION_FAILED',
        message: 'That message could not be sent. Check the text and try again.',
      },
    });
    return;
  }

  try {
    const result = await handler.chat(messages);
    replyJson(response, 200, result);
  } catch (error) {
    const failure = mapChatFailure(error);
    replyJson(response, failure.statusCode, {
      error: { code: failure.code, message: failure.message },
    });
  }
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

    if (
      pathname !== '/status' &&
      pathname !== '/revoke' &&
      pathname !== '/chat'
    ) {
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
    if (
      (pathname === '/revoke' || pathname === '/chat') &&
      request.method !== 'POST'
    ) {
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

    if (pathname === '/chat') {
      // The promise is contained: every branch answers the response, and a
      // rejected body read (client reset) simply stops here.
      void handleChatRequest(request, response, options.chat).catch(() => {
        // The caller went away mid-request; nothing to answer.
      });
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
