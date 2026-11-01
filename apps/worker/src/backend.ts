import { spawn } from 'node:child_process';

/**
 * Inference backends (worker-execution plan, Task 4).
 *
 * A backend is a token source only: it never talks to the control plane, never
 * persists output, and never logs prompt or token text. `CannedBackend` is the
 * deterministic fixture used until real model weights land; `SubprocessBackend`
 * is the seam where those weights will plug in.
 */

export interface TokenChunk {
  token: string;
  index: number;
}

export interface GenerateOptions {
  maxTokens: number;
  /** Aborted on shutdown; backends must stop as soon as practical. */
  signal: AbortSignal;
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
  const { response, thinking, done } = parsed as {
    response?: unknown;
    thinking?: unknown;
    done?: unknown;
  };
  // LFM3 (and other thinking models) stream reasoning in `thinking`
  // separately from `response`; both arrive in chronological order.
  const text =
    (typeof thinking === 'string' ? thinking : '') +
    (typeof response === 'string' ? response : '');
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
 */
export class OllamaBackend implements InferenceBackend {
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
    { maxTokens, signal }: GenerateOptions,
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
            options: { num_predict: requested },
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
            pending += parsed.text;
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
      const tail = pending.trim();
      if (tail.length > 0 && emitted < requested) {
        onToken({ token: tail, index: emitted });
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }
}
