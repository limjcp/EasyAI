import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

/**
 * JSON-line client for `src-tauri/core/examples/supervisor_harness.rs`.
 *
 * The harness is the real `easyai-worker-core` supervisor exposed over stdin,
 * so the e2e exercises the same spawn/status/pause/resume/backoff code the
 * Tauri shell calls — without opening a window.
 */

export interface SidecarStatus {
  state: string;
  jobId?: string;
  model?: string;
  jobsCompleted: number;
  tokensProduced: number;
  uptimeMs: number;
  restarts: number;
  lastError?: string;
}

export interface ControlStatus {
  id: string;
  state: string;
  restarts: number;
  attempts: number;
  pid: number | null;
  lastError: string | null;
  logPath: string | null;
}

export interface SpawnSidecarOptions {
  program: string;
  args?: string[];
  cwd?: string;
  env: Record<string, string>;
  dataDir: string;
  maxRestarts?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
}

interface Reply {
  ok: boolean;
  code?: string;
  message?: string;
  id?: string;
  status?: SidecarStatus;
  control?: ControlStatus;
}

export class SupervisorHarness {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly lines: string[] = [];
  private waiter: { resolve: (line: string) => void; reject: (error: Error) => void } | null =
    null;
  private readonly exitError: Promise<never>;
  private chain: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(binary: string) {
    this.child = spawn(binary, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');

    let buffer = '';
    this.child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) {
          break;
        }
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line.length === 0) {
          continue;
        }
        if (this.waiter) {
          const waiter = this.waiter;
          this.waiter = null;
          waiter.resolve(line);
        } else {
          this.lines.push(line);
        }
      }
    });
    let stderr = '';
    this.child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    this.exitError = new Promise<never>((_resolve, reject) => {
      this.child.once('exit', (code) => {
        this.closed = true;
        const error = new Error(
          `supervisor harness exited with ${code ?? 'unknown'}: ${stderr.trim()}`,
        );
        if (this.waiter) {
          const waiter = this.waiter;
          this.waiter = null;
          waiter.reject(error);
        }
        reject(error);
      });
    });
    // The race in `request` observes this promise; a later exit (after a
    // successful reply) must not become an unhandled rejection.
    this.exitError.catch(() => undefined);
  }

  private readLine(): Promise<string> {
    const buffered = this.lines.shift();
    if (buffered !== undefined) {
      return Promise.resolve(buffered);
    }
    if (this.closed) {
      return Promise.reject(new Error('supervisor harness is closed'));
    }
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
  }

  private request(command: Record<string, unknown>): Promise<Reply> {
    const run = this.chain.then(async () => {
      if (this.closed) {
        throw new Error('supervisor harness is closed');
      }
      this.child.stdin.write(`${JSON.stringify(command)}\n`);
      const line = await Promise.race([this.readLine(), this.exitError]);
      return JSON.parse(line) as Reply;
    });
    // Keep the queue alive after a rejected command so later calls report
    // their own error instead of inheriting the previous one.
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async ok(command: Record<string, unknown>): Promise<Reply> {
    const reply = await this.request(command);
    if (!reply.ok) {
      throw new Error(`${reply.code ?? 'HARNESS_ERROR'}: ${reply.message ?? ''}`);
    }
    return reply;
  }

  async spawnSidecar(options: SpawnSidecarOptions): Promise<string> {
    const reply = await this.ok({
      cmd: 'spawn',
      program: options.program,
      args: options.args ?? [],
      cwd: options.cwd,
      env: options.env,
      dataDir: options.dataDir,
      maxRestarts: options.maxRestarts,
      backoffBaseMs: options.backoffBaseMs,
      backoffMaxMs: options.backoffMaxMs,
    });
    if (!reply.id) {
      throw new Error('harness did not return a supervisor id');
    }
    return reply.id;
  }

  async status(id: string): Promise<SidecarStatus> {
    const reply = await this.ok({ cmd: 'status', id });
    if (!reply.status) {
      throw new Error('harness status reply is missing status');
    }
    return reply.status;
  }

  async control(id: string): Promise<ControlStatus> {
    const reply = await this.ok({ cmd: 'control', id });
    if (!reply.control) {
      throw new Error('harness control reply is missing control');
    }
    return reply.control;
  }

  async pause(id: string, graceMs = 3_000): Promise<void> {
    await this.ok({ cmd: 'pause', id, graceMs });
  }

  async resume(id: string): Promise<void> {
    await this.ok({ cmd: 'resume', id });
  }

  async kill(id: string, graceMs = 3_000): Promise<void> {
    await this.ok({ cmd: 'kill', id, graceMs });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    try {
      await this.request({ cmd: 'shutdown' });
    } catch {
      // The process may already be gone.
    }
    this.closed = true;
    if (this.child.exitCode === null && this.child.pid !== undefined) {
      this.child.kill();
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && this.child.exitCode === null) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  }
}
