import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Process helpers for the packaged-sidecar e2e (Task 6).
 *
 * Everything is launched directly with `process.execPath` + the server
 * package's tsx CLI, so no shell quoting is involved and the same workspace
 * dependencies the server uses are resolved.
 */

const SUPPORT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const WORKER_UI_ROOT = path.resolve(SUPPORT_DIR, '..', '..');
export const REPO_ROOT = path.resolve(WORKER_UI_ROOT, '..', '..');
export const SERVER_DIR = path.join(REPO_ROOT, 'apps', 'server');
export const TSX_CLI = path.join(SERVER_DIR, 'node_modules', 'tsx', 'dist', 'cli.mjs');
export const HARNESS_BIN =
  process.env.EASYAI_E2E_HARNESS ??
  path.join(
    WORKER_UI_ROOT,
    'src-tauri',
    'target',
    'debug',
    'examples',
    'supervisor_harness.exe',
  );
export const SIDECAR_BIN =
  process.env.EASYAI_E2E_SIDECAR ??
  path.join(
    WORKER_UI_ROOT,
    'src-tauri',
    'binaries',
    'easyai-worker-x86_64-pc-windows-gnu.exe',
  );
export const DB_FIXTURE = path.join(
  SERVER_DIR,
  'tests',
  'helpers',
  'workerUiE2eDb.ts',
);

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Resolves to an unused loopback port. */
export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        reject(new Error('could not allocate a port'));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

interface ScriptResult {
  stdout: string;
  stderr: string;
}

/** Runs a server-package tsx script (migrate, seed, or the DB fixture). */
export function runServerScript(
  script: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): ScriptResult {
  const scriptPath = path.isAbsolute(script)
    ? script
    : path.join(SERVER_DIR, script);
  try {
    const result = execFileSync(process.execPath, [TSX_CLI, scriptPath, ...args], {
      cwd: SERVER_DIR,
      env,
      encoding: 'utf8',
      timeout: 120_000,
      windowsHide: true,
    });
    return { stdout: result, stderr: '' };
  } catch (error) {
    const failure = error as {
      stdout?: string;
      stderr?: string;
      message?: string;
      status?: number | null;
    };
    throw new Error(
      `server script ${path.basename(scriptPath)} failed (exit ${failure.status ?? 'unknown'}):\n` +
        `${failure.stderr ?? ''}${failure.stdout ?? ''}`,
      { cause: error },
    );
  }
}

/** Parses the fixture's single JSON line without being fooled by tsx noise. */
export function lastJsonLine(stdout: string): string {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('{') && line.endsWith('}'));
  const last = lines.at(-1);
  if (!last) {
    throw new Error(`expected one JSON line, got:\n${stdout}`);
  }
  return last;
}

export interface ServerHandle {
  url: string;
  port: number;
  output(): string;
  stop(): Promise<void>;
}

async function waitForHealth(url: string, child: ChildProcess, output: () => string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`server exited with ${child.exitCode}:\n${output()}`);
    }
    try {
      const response = await fetch(`${url}/health`, {
        signal: AbortSignal.timeout(1_000),
      });
      if (response.ok) {
        return;
      }
    } catch {
      // Not listening yet.
    }
    await sleep(100);
  }
  throw new Error(`server did not become healthy:\n${output()}`);
}

/** Starts the real control plane (`src/server.ts`) on a free loopback port. */
export async function startServer(env: NodeJS.ProcessEnv): Promise<ServerHandle> {
  const port = await freePort();
  const child = spawn(process.execPath, [TSX_CLI, 'src/server.ts'], {
    cwd: SERVER_DIR,
    env: { ...env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });

  const url = `http://127.0.0.1:${port}`;
  try {
    await waitForHealth(url, child, () => `${stdout}\n${stderr}`);
  } catch (error) {
    child.kill();
    throw error;
  }

  return {
    url,
    port,
    output: () => `${stdout}\n${stderr}`,
    async stop() {
      if (child.exitCode !== null) {
        return;
      }
      child.kill('SIGTERM');
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && child.exitCode === null) {
        await sleep(50);
      }
      if (child.exitCode === null && child.pid !== undefined) {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          windowsHide: true,
        });
      }
    },
  };
}
