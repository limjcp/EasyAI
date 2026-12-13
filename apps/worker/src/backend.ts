import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import path from 'node:path';

export { DEFAULT_RPC_LISTEN_PORT } from './config.js';
import {
  createVisibleTextFilter,
  DEFAULT_STOP_SEQUENCES,
} from './visibleTextFilter.js';

export { createVisibleTextFilter };
export type { VisibleTextFilter } from './visibleTextFilter.js';

/**
 * Resolved sampling (chat-template fix): server `ResolvedSampling` shape
 * verbatim over the wire (`repetitionPenalty` included). `top_p` is omitted
 * entirely when the caller did not supply it.
 */
export interface SamplingOptions {
  temperature: number;
  top_k: number;
  repetitionPenalty: number;
  top_p?: number;
  stop: string[];
}

/**
 * Official LFM3 sampling defaults, applied worker-side when an (older)
 * server's accept response carries no `sampling` block.
 */
export const DEFAULT_SAMPLING: SamplingOptions = {
  temperature: 0.1,
  top_k: 50,
  repetitionPenalty: 1.1,
  stop: [...DEFAULT_STOP_SEQUENCES],
};

/**
 * Wire fields shared by Ollama `options` and llama.cpp `/completion`: only
 * defined sampling fields are present — never `undefined` values.
 */
function samplingWireFields(
  sampling: SamplingOptions | undefined,
): Record<string, number | string[]> {
  if (sampling === undefined) {
    return {};
  }
  const fields: Record<string, number | string[]> = {};
  if (typeof sampling.temperature === 'number') {
    fields.temperature = sampling.temperature;
  }
  if (typeof sampling.top_k === 'number') {
    fields.top_k = sampling.top_k;
  }
  if (typeof sampling.repetitionPenalty === 'number') {
    fields.repeat_penalty = sampling.repetitionPenalty;
  }
  if (typeof sampling.top_p === 'number') {
    fields.top_p = sampling.top_p;
  }
  if (Array.isArray(sampling.stop)) {
    fields.stop = [...sampling.stop];
  }
  return fields;
}

/**
 * Inference backends (worker-execution plan, Task 4; pipeline roles added by
 * the pipeline-parallel plan, Task 4).
 *
 * A backend is a token source only: it never talks to the control plane, never
 * persists output, and never logs prompt or token text. `CannedBackend` is the
 * deterministic fixture used until real model weights land; `SubprocessBackend`
 * is the seam where those weights will plug in. `LlamacppBackend` drives a real
 * `llama-server` for a pipeline front worker; `RpcBackendHost` spawns
 * `ggml-rpc-server` for an RPC worker (no weights, no prompt).
 */

export interface TokenChunk {
  token: string;
  index: number;
}

export interface GenerateOptions {
  maxTokens: number;
  /** Aborted on shutdown; backends must stop as soon as practical. */
  signal: AbortSignal;
  /**
   * Resolved sampling from the accept response. Real backends (Ollama,
   * llama.cpp) forward the defined fields and feed raw text through the
   * visible-text filter; canned/subprocess backends ignore it.
   */
  sampling?: SamplingOptions;
}

export type TokenSink = (chunk: TokenChunk) => void;

export interface InferenceBackend {
  generate(
    prompt: string,
    opts: GenerateOptions,
    onToken: TokenSink,
  ): Promise<void>;
}

/**
 * Exactly the words of `MOCK_TOKENS` in
 * `apps/server/src/jobs/mockExecutor.ts`, in order. The worker package cannot
 * import server internals, so the list is duplicated deliberately and verified
 * by `tests/loop.test.ts`; the server file is the source of truth for changes.
 */
export const CANNED_TOKENS = [
  'Hello',
  'from',
  'the',
  'mock',
  'executor',
] as const;

function abortError(): Error {
  const error = new Error('generation aborted');
  error.name = 'AbortError';
  return error;
}

export function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' ||
      (error as { code?: unknown }).code === 'ABORT_ERR')
  );
}

/** Deterministic backend used for development, tests and the e2e fixture. */
export class CannedBackend implements InferenceBackend {
  private readonly tokens: readonly string[];

  constructor(tokens: readonly string[] = CANNED_TOKENS) {
    this.tokens = tokens;
  }

  async generate(
    _prompt: string,
    { maxTokens, signal }: GenerateOptions,
    onToken: TokenSink,
  ): Promise<void> {
    const requested = Number.isFinite(maxTokens)
      ? Math.max(0, Math.trunc(maxTokens))
      : 0;
    const limit = Math.min(this.tokens.length, requested);
    for (let index = 0; index < limit; index += 1) {
      if (signal.aborted) {
        throw abortError();
      }
      onToken({ token: this.tokens[index]!, index });
    }
  }
}

/**
 * Splits `BACKEND_CMD` into argv without a shell. Quoted segments survive
 * (`"C:\Program Files\node.exe" script.mjs`); backslashes are literal path
 * separators, never escapes, because this runs on Windows too.
 */
export function splitCommand(command: string): {
  file: string;
  args: string[];
} {
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (const char of command) {
    if (quote !== null) {
      if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
    } else if (/\s/.test(char)) {
      if (current.length > 0) {
        parts.push(current);
        current = '';
      }
    } else {
      current += char;
    }
  }

  if (quote !== null) {
    throw new Error('BACKEND_CMD has an unterminated quote');
  }
  if (current.length > 0) {
    parts.push(current);
  }
  if (parts.length === 0) {
    throw new Error('BACKEND_CMD is empty');
  }
  return { file: parts[0]!, args: parts.slice(1) };
}

function parseChunk(line: string, lineNumber: number): TokenChunk {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    // The line may contain prompt/token text: report the position only.
    throw new Error(`backend emitted invalid NDJSON at line ${lineNumber}`);
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error(`backend emitted an invalid token chunk at line ${lineNumber}`);
  }
  const { token, index } = parsed as { token?: unknown; index?: unknown };
  if (
    typeof token !== 'string' ||
    typeof index !== 'number' ||
    !Number.isSafeInteger(index) ||
    index < 0
  ) {
    throw new Error(`backend emitted an invalid token chunk at line ${lineNumber}`);
  }
  return { token, index };
}

/**
 * Spawns `BACKEND_CMD` per generation. The prompt is written to the child's
 * stdin as one JSON line (`{prompt, maxTokens}`) so it never appears in the
 * process argv or environment; the child emits NDJSON `{token,index}` lines on
 * stdout. Abort kills the child process.
 */
export class SubprocessBackend implements InferenceBackend {
  private readonly command: string;

  constructor(command: string) {
    if (command.trim().length === 0) {
      throw new TypeError('SubprocessBackend requires a command');
    }
    this.command = command;
  }

  generate(
    prompt: string,
    { maxTokens, signal }: GenerateOptions,
    onToken: TokenSink,
  ): Promise<void> {
    if (signal.aborted) {
      return Promise.reject(abortError());
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let buffer = '';
      let lineNumber = 0;

      const { file, args } = splitCommand(this.command);
      const child = spawn(file, args, {
        stdio: ['pipe', 'pipe', 'inherit'],
        windowsHide: true,
      });

      const finish = (error?: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener('abort', onAbort);
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      };

      const fail = (error: Error): void => {
        child.kill();
        finish(error);
      };

      function onAbort(): void {
        child.kill();
        finish(abortError());
      }

      signal.addEventListener('abort', onAbort, { once: true });

      child.on('error', (error) => {
        finish(new Error(`backend process failed to start: ${error.message}`));
      });

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        if (settled) {
          return;
        }
        buffer += chunk;
        let newline = buffer.indexOf('\n');
        while (newline !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf('\n');
          if (line.length === 0) {
            continue;
          }
          lineNumber += 1;
          try {
            onToken(parseChunk(line, lineNumber));
          } catch (error) {
            fail(
              error instanceof Error
                ? error
                : new Error('backend token handling failed'),
            );
            return;
          }
          if (settled) {
            return;
          }
        }
      });

      child.on('close', (code, signalName) => {
        if (settled) {
          return;
        }
        const trailing = buffer.trim();
        if (trailing.length > 0) {
          lineNumber += 1;
          try {
            onToken(parseChunk(trailing, lineNumber));
          } catch (error) {
            fail(
              error instanceof Error
                ? error
                : new Error('backend token handling failed'),
            );
            return;
          }
        }
        if (code === 0) {
          finish();
          return;
        }
        finish(
          new Error(
            `backend exited with code ${code === null ? 'null' : String(code)}${
              signalName ? ` (${signalName})` : ''
            }`,
          ),
        );
      });

      // The child may exit without reading stdin; EPIPE is not a worker error.
      child.stdin?.on('error', () => {});
      child.stdin?.end(`${JSON.stringify({ prompt, maxTokens })}\n`);
    });
  }
}

export interface OllamaBackendOptions {
  /** Ollama origin, e.g. `http://localhost:11434` (no trailing slash). */
  host: string;
  /** Model tag to generate with, e.g. `lfm3:latest`. */
  model: string;
}

export const DEFAULT_OLLAMA_HOST = 'http://localhost:11434';

/** Parses one Ollama `/api/generate` NDJSON line; returns `null` for keep-alives. */
function parseOllamaLine(line: string): { text: string; done: boolean } | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // The line may contain token text: report the position only.
    throw new Error('ollama emitted invalid NDJSON');
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error('ollama emitted an invalid response chunk');
  }
  const { response, done } = parsed as {
    response?: unknown;
    done?: unknown;
  };
  // LFM3 (and other thinking models) stream reasoning in `thinking`
  // separately from `response`. That reasoning is never visible text
  // (chat-template fix): only `response` is returned, and it still passes
  // through the visible-text filter downstream.
  const text = typeof response === 'string' ? response : '';
  if (typeof done !== 'boolean') {
    throw new Error('ollama emitted an invalid response chunk');
  }
  return { text, done };
}

/**
 * Streams tokens from a locally running Ollama (`/api/generate`). Response
 * text is split into whitespace-separated word chunks with contiguous indices
 * so the worker loop can batch them like any other backend. Prompt and token
 * text are never logged; only counts and error shapes leave this class.
 */export class OllamaBackend implements InferenceBackend {
  private readonly host: string;
  private readonly model: string;

  constructor(options: OllamaBackendOptions) {
    const host = options.host.trim().replace(/\/+$/, '');
    if (host.length === 0) {
      throw new TypeError('OllamaBackend requires a host');
    }
    if (options.model.trim().length === 0) {
      throw new TypeError('OllamaBackend requires a model');
    }
    this.host = host;
    this.model = options.model.trim();
  }

  async generate(
    prompt: string,
    { maxTokens, signal, sampling }: GenerateOptions,
    onToken: TokenSink,
  ): Promise<void> {
    if (signal.aborted) {
      throw abortError();
    }
    const requested = Number.isFinite(maxTokens)
      ? Math.max(0, Math.trunc(maxTokens))
      : 0;

    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      let response: Response;
      try {
        response = await fetch(`${this.host}/api/generate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: this.model,
            prompt,
            stream: true,
            options: {
              num_predict: requested,
              ...samplingWireFields(sampling),
            },
          }),
          signal: controller.signal,
        });
      } catch (error) {
        if (signal.aborted || controller.signal.aborted) {
          throw abortError();
        }
        throw new Error(
          `ollama request failed: ${error instanceof Error ? error.message : 'unknown error'}`,
        );
      }
      if (!response.ok || !response.body) {
        throw new Error(`ollama responded with status ${response.status}`);
      }

      let emitted = 0;
      let pending = '';
      let finished = false;
      // Raw response text goes through the visible-text filter BEFORE the
      // whitespace word-splitter: <think> blocks and stop markers (also
      // split across chunks) never become tokens.
      const filter = createVisibleTextFilter({ stop: sampling?.stop });
      const drainWords = (): void => {
        let boundary = pending.search(/\s/);
        while (boundary !== -1 && emitted < requested) {
          const word = pending.slice(0, boundary);
          pending = pending.slice(boundary + 1).replace(/^\s+/, '');
          if (word.length > 0) {
            onToken({ token: word, index: emitted });
            emitted += 1;
          }
          boundary = pending.search(/\s/);
        }
      };
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let lineBuffer = '';
      try {
        for (;;) {
          if (signal.aborted) {
            throw abortError();
          }
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          lineBuffer += decoder.decode(value, { stream: true });
          let newline = lineBuffer.indexOf('\n');
          while (newline !== -1) {
            const parsed = parseOllamaLine(
              lineBuffer.slice(0, newline),
            );
            lineBuffer = lineBuffer.slice(newline + 1);
            newline = lineBuffer.indexOf('\n');
            if (parsed === null) {
              continue;
            }
            pending += filter.push(parsed.text);
            drainWords();
            if (emitted >= requested || parsed.done) {
              finished = true;
              break;
            }
          }
          if (finished) {
            break;
          }
        }
      } finally {
        reader.releaseLock();
      }
      pending += filter.flush();
      drainWords();
      const tail = pending.trim();
      if (tail.length > 0 && emitted < requested) {
        onToken({ token: tail, index: emitted });
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * Pipeline-parallel front/RPC backends (pipeline-parallel plan, Task 4).
 *
 * Rulings baked in here (do not relitigate):
 * - `ggml-rpc-server` takes no `-m`: RPC backends need no local GGUF; the front
 *   ships tensors. `RpcBackendHost` therefore has no model option at all.
 * - `-d CUDA0` is best-effort: an "unknown device" exit is retried without
 *   `-d`, matching the spike's CPU fallback.
 * - The accept block is the authority for the front's weights:
 *   `MODEL_DIR/<ggufSha256>.gguf` is hashed and must match before spawn.
 */

/** Upper bound on `ggml-rpc-server` spawn -> TCP-accept. */
export const RPC_SPAWN_WAIT_MS = 30_000;

/** Upper bound on `llama-server` spawn -> `/health` (model load included). */
export const LLAMACPP_START_WAIT_MS = 120_000;

/** The spike loaded every layer on the GPU (`-ngl 99`). */
export const LLAMACPP_MAX_GPU_LAYERS = 99;

const LLAMA_HEALTH_POLL_MS = 100;
const RPC_TCP_POLL_MS = 50;
const PROCESS_KILL_WAIT_MS = 2_000;
const CHILD_STDERR_KEEP_BYTES = 4_096;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256File(file: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.once('error', reject);
    stream.once('end', () => resolve(hash.digest('hex')));
  });
}

export interface GgufVerifyOptions {
  /** Operator-configured directory holding hash-named GGUF files. */
  modelDir: string;
  /** Lowercase 64-char SHA-256 from the accept block. */
  ggufSha256: string;
}

/**
 * Resolves `MODEL_DIR/<ggufSha256>.gguf` and verifies its SHA-256. Run before
 * any spawn so mismatched weights fail closed (Review Focus line 3).
 */
export async function verifyGgufModel(
  options: GgufVerifyOptions,
): Promise<string> {
  const sha = options.ggufSha256.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha)) {
    throw new Error('accept block carries an invalid ggufSha256');
  }
  const modelPath = path.join(options.modelDir, `${sha}.gguf`);
  try {
    await stat(modelPath);
  } catch {
    throw new Error(`GGUF model file is missing from MODEL_DIR: ${sha}.gguf`);
  }
  const actual = await sha256File(modelPath);
  if (actual !== sha) {
    throw new Error(`GGUF SHA-256 mismatch for ${sha}.gguf`);
  }
  return modelPath;
}

async function reserveLocalPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        reject(new Error('failed to reserve a local port'));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

async function probeLlamaHealth(
  fetchImpl: typeof fetch,
  port: number,
): Promise<boolean> {
  try {
    const response = await fetchImpl(
      `http://127.0.0.1:${String(port)}/health`,
      { signal: AbortSignal.timeout(1_000) },
    );
    return response.ok;
  } catch {
    return false;
  }
}

function parseLlamaEvent(data: string): { text: string; done: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    // The line may contain token text: report the shape only.
    throw new Error('llama-server emitted invalid SSE data');
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error('llama-server emitted an invalid SSE event');
  }
  const { content, stop } = parsed as { content?: unknown; stop?: unknown };
  if (content !== undefined && typeof content !== 'string') {
    throw new Error('llama-server emitted an invalid SSE event');
  }
  return {
    text: typeof content === 'string' ? content : '',
    done: stop === true,
  };
}

export interface LlamacppBackendOptions {
  /** Operator-installed `llama-server` binary. */
  serverBin: string;
  /** Directory holding `<ggufSha256>.gguf`; the accept block names the hash. */
  modelDir: string;
  /** SHA-256 of the GGUF the job must load (front `pipeline.ggufSha256`). */
  ggufSha256: string;
  /** `host:port` of each assigned RPC backend, in llama.cpp server order. */
  rpcPeers?: readonly string[];
  /** Bound on spawn -> health; overridable for tests. */
  startWaitMs?: number;
  /** Injectable for tests; defaults to node's `spawn`. */
  spawn?: typeof spawn;
  /** Injectable for tests; defaults to global `fetch`. */
  fetch?: typeof fetch;
}

/**
 * Front-worker backend: spawns `llama-server` for one pipeline assignment,
 * streams `/completion` SSE, then stops the child. The prompt travels over
 * loopback HTTP only and never appears in argv or environment.
 */
export class LlamacppBackend implements InferenceBackend {
  private readonly serverBin: string;
  private readonly modelDir: string;
  private readonly ggufSha256: string;
  private readonly rpcPeers: readonly string[];
  private readonly startWaitMs: number;
  private readonly spawnImpl: typeof spawn;
  private readonly fetchImpl: typeof fetch;

  private child: ChildProcess | null = null;
  private exitPromise: Promise<void> | null = null;
  private port: number | null = null;

  constructor(options: LlamacppBackendOptions) {
    if (options.serverBin.trim().length === 0) {
      throw new TypeError('LlamacppBackend requires a server binary');
    }
    if (options.modelDir.trim().length === 0) {
      throw new TypeError('LlamacppBackend requires a model directory');
    }
    if (options.ggufSha256.trim().length === 0) {
      throw new TypeError('LlamacppBackend requires a GGUF SHA-256');
    }
    this.serverBin = options.serverBin;
    this.modelDir = options.modelDir;
    this.ggufSha256 = options.ggufSha256;
    this.rpcPeers = options.rpcPeers ?? [];
    this.startWaitMs = options.startWaitMs ?? LLAMACPP_START_WAIT_MS;
    this.spawnImpl = options.spawn ?? spawn;
    this.fetchImpl = options.fetch ?? fetch;
  }

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  /** Verifies the GGUF, spawns `llama-server`, and waits for `/health`. */
  async start(): Promise<void> {
    if (this.child !== null) {
      throw new Error('llama-server is already running');
    }
    // Fail-closed before any process exists (Review Focus line 3).
    const modelPath = await verifyGgufModel({
      modelDir: this.modelDir,
      ggufSha256: this.ggufSha256,
    });

    const port = await reserveLocalPort();
    const args = [
      '--port',
      String(port),
      '-m',
      modelPath,
      '-ngl',
      String(LLAMACPP_MAX_GPU_LAYERS),
    ];
    const peers = this.rpcPeers
      .map((peer) => peer.trim())
      .filter((peer) => peer.length > 0);
    if (peers.length > 0) {
      args.push('--rpc', peers.join(','));
    }

    let spawnError: Error | null = null;
    const exit = { done: false };
    let resolveExit: () => void = () => {};
    const child = this.spawnImpl(this.serverBin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    this.port = port;
    this.exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    child.once('close', () => {
      exit.done = true;
      resolveExit();
    });
    child.once('error', (error: Error) => {
      spawnError = error;
      exit.done = true;
      resolveExit();
    });
    // Drain stdout/stderr so a chatty child cannot block on a full pipe.
    // Neither stream is ever logged: it may contain operator paths.
    child.stdout?.on('data', () => {});
    child.stderr?.on('data', () => {});

    const deadline = Date.now() + this.startWaitMs;
    while (Date.now() < deadline) {
      if (spawnError !== null) {
        const message = (spawnError as Error).message;
        await this.stop();
        throw new Error(`llama-server failed to start: ${message}`);
      }
      if (exit.done) {
        await this.stop();
        throw new Error('llama-server exited before becoming healthy');
      }
      if (await probeLlamaHealth(this.fetchImpl, port)) {
        return;
      }
      await delay(LLAMA_HEALTH_POLL_MS);
    }

    await this.stop();
    throw new Error('llama-server did not become healthy in time');
  }

  async generate(
    prompt: string,
    { maxTokens, signal, sampling }: GenerateOptions,
    onToken: TokenSink,
  ): Promise<void> {
    if (signal.aborted) {
      throw abortError();
    }
    const port = this.port;
    if (port === null || this.child === null) {
      throw new Error('llama-server is not running');
    }
    const requested = Number.isFinite(maxTokens)
      ? Math.max(0, Math.trunc(maxTokens))
      : 0;
    if (requested === 0) {
      return;
    }

    const controller = new AbortController();
    let abortRequested = false;
    const onAbort = (): void => {
      abortRequested = true;
      controller.abort();
      this.killChild();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(
          `http://127.0.0.1:${String(port)}/completion`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              prompt,
              n_predict: requested,
              stream: true,
              ...samplingWireFields(sampling),
            }),
            signal: controller.signal,
          },
        );
      } catch (error) {
        if (abortRequested || signal.aborted) {
          throw abortError();
        }
        throw new Error(
          `llama-server request failed: ${
            error instanceof Error ? error.message : 'unknown error'
          }`,
        );
      }
      if (!response.ok || !response.body) {
        throw new Error(
          `llama-server responded with status ${response.status}`,
        );
      }

      let emitted = 0;
      let pending = '';
      let finished = false;
      // Raw SSE content goes through the visible-text filter BEFORE the
      // whitespace word-splitter, so <think> blocks and stop markers (also
      // split across chunks) never become tokens. parseLlamaEvent just
      // passes content through; the filter owns think-stripping now.
      const filter = createVisibleTextFilter({ stop: sampling?.stop });
      const drainWords = (): void => {
        let boundary = pending.search(/\s/);
        while (boundary !== -1 && emitted < requested) {
          const word = pending.slice(0, boundary);
          pending = pending.slice(boundary + 1).replace(/^\s+/, '');
          if (word.length > 0) {
            onToken({ token: word, index: emitted });
            emitted += 1;
          }
          boundary = pending.search(/\s/);
        }
      };
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        while (!finished) {
          if (signal.aborted) {
            throw abortError();
          }
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          let newline = buffer.indexOf('\n');
          while (newline !== -1) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            newline = buffer.indexOf('\n');
            if (!line.startsWith('data:')) {
              continue;
            }
            const data = line.slice('data:'.length).trim();
            if (data === '[DONE]') {
              finished = true;
              break;
            }
            const event = parseLlamaEvent(data);
            pending += filter.push(event.text);
            drainWords();
            if (emitted >= requested || event.done) {
              finished = true;
              break;
            }
          }
        }
      } finally {
        if (emitted >= requested) {
          // Token budget reached: close the stream rather than read the rest.
          await reader.cancel().catch(() => {});
        }
        reader.releaseLock();
      }

      if (emitted < requested) {
        pending += filter.flush();
        drainWords();
      }
      if (emitted < requested) {
        const tail = pending.trim();
        if (tail.length > 0) {
          onToken({ token: tail, index: emitted });
        }
      }
    } catch (error) {
      if (abortRequested || signal.aborted) {
        throw abortError();
      }
      throw error instanceof Error
        ? error
        : new Error('llama-server generation failed');
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** Stops the child; safe to call more than once. */
  async stop(): Promise<void> {
    const child = this.child;
    if (child === null) {
      return;
    }
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
    await Promise.race([
      this.exitPromise ?? Promise.resolve(),
      delay(PROCESS_KILL_WAIT_MS),
    ]);
    this.child = null;
    this.exitPromise = null;
    this.port = null;
  }

  private killChild(): void {
    const child = this.child;
    if (
      child !== null &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      child.kill();
    }
  }
}

async function tryTcpConnect(port: number): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(500, () => finish(false));
  });
}

export interface RpcBackendHostOptions {
  /** Operator-installed `ggml-rpc-server` binary. */
  serverBin: string;
  /** Local port the backend listens on (`RPC_LISTEN_PORT`). */
  port: number;
  /** GPU device for `-d`; defaults to `CUDA0` and falls back to CPU. */
  device?: string;
  /** Bound on spawn -> TCP-accept; defaults to `RPC_SPAWN_WAIT_MS`. */
  spawnWaitMs?: number;
  /** Injectable for tests; defaults to node's `spawn`. */
  spawn?: typeof spawn;
}

/**
 * RPC-worker backend host. It deliberately takes no model file: the front
 * worker ships tensors over llama.cpp's RPC protocol (`ggml-rpc-server` has no
 * `-m` flag).
 *
 * Invariant (Task 2, restored by Task 5 fix A): the worker calls `start()` —
 * and therefore this class resolves only once the port accepts connections —
 * before it accepts any rpc assignment. The control plane's front rendezvous
 * treats an ACCEPTED rpc row as "backend listening"; `start()` must not return
 * early on a spawned-but-not-listening process.
 */
export class RpcBackendHost {
  private readonly serverBin: string;
  private readonly port: number;
  private readonly device: string;
  private readonly spawnWaitMs: number;
  private readonly spawnImpl: typeof spawn;

  private child: ChildProcess | null = null;
  private exitPromise: Promise<void> | null = null;
  private lastStderr = '';

  constructor(options: RpcBackendHostOptions) {
    if (options.serverBin.trim().length === 0) {
      throw new TypeError('RpcBackendHost requires a server binary');
    }
    if (!Number.isSafeInteger(options.port) || options.port < 1) {
      throw new TypeError('RpcBackendHost requires a valid TCP port');
    }
    this.serverBin = options.serverBin;
    this.port = options.port;
    this.device = options.device ?? 'CUDA0';
    this.spawnWaitMs = options.spawnWaitMs ?? RPC_SPAWN_WAIT_MS;
    this.spawnImpl = options.spawn ?? spawn;
  }

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  async start(): Promise<void> {
    if (this.child !== null) {
      throw new Error('ggml-rpc-server is already running');
    }
    const deadline = Date.now() + this.spawnWaitMs;

    const withDevice = await this.spawnAndWait(
      ['-d', this.device, '-p', String(this.port)],
      deadline,
    );
    if (withDevice === 'listening') {
      return;
    }

    // Spike fact: a missing CUDA backend fails as "unknown device"; the CUDA
    // device flag is best-effort, so the retry without `-d` is the CPU path.
    if (withDevice === 'exited' && /unknown device/i.test(this.lastStderr)) {
      const withoutDevice = await this.spawnAndWait(
        ['-p', String(this.port)],
        deadline,
      );
      if (withoutDevice === 'listening') {
        return;
      }
      await this.stop();
      throw new Error(
        withoutDevice === 'timeout'
          ? 'ggml-rpc-server did not listen in time'
          : 'ggml-rpc-server exited before listening',
      );
    }

    await this.stop();
    throw new Error(
      withDevice === 'timeout'
        ? 'ggml-rpc-server did not listen in time'
        : 'ggml-rpc-server exited before listening',
    );
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (child === null) {
      return;
    }
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
    await Promise.race([
      this.exitPromise ?? Promise.resolve(),
      delay(PROCESS_KILL_WAIT_MS),
    ]);
    this.child = null;
    this.exitPromise = null;
  }

  private async spawnAndWait(
    args: readonly string[],
    deadline: number,
  ): Promise<'listening' | 'exited' | 'timeout'> {
    this.lastStderr = '';
    const child = this.spawnImpl(this.serverBin, [...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;

    const exit = { done: false };
    let resolveExit: () => void = () => {};
    this.exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    child.once('close', () => {
      exit.done = true;
      resolveExit();
    });
    child.once('error', (error: Error) => {
      this.lastStderr =
        `${this.lastStderr}\nspawn error: ${error.message}`.slice(
          -CHILD_STDERR_KEEP_BYTES,
        );
      exit.done = true;
      resolveExit();
    });
    child.stdout?.on('data', () => {});
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      this.lastStderr = `${this.lastStderr}${chunk}`.slice(
        -CHILD_STDERR_KEEP_BYTES,
      );
    });

    while (Date.now() < deadline) {
      if (exit.done) {
        await this.stop();
        return 'exited';
      }
      if (await tryTcpConnect(this.port)) {
        return 'listening';
      }
      await delay(RPC_TCP_POLL_MS);
    }
    await this.stop();
    return 'timeout';
  }
}
