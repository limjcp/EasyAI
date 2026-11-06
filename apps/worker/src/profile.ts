import { execFile } from 'node:child_process';
import { cpus, freemem, platform, release, totalmem } from 'node:os';

/**
 * Hardware profile (native worker app, Task 1).
 *
 * Collected at enroll and sent as capability claims: CPU vendor/model (Node
 * `os`), logical cores, system RAM total/free (Node `os`), OS + runtime
 * versions, and NVIDIA GPU model/driver/VRAM total+free via `nvidia-smi`.
 * AMD/Intel adapter details are deliberately best-effort `unknown` this slice
 * (spec §5.3/§6): there is no portable, privilege-free query for them.
 *
 * Privacy: the query asks only for name/driver/memory. It never reads serials,
 * UUIDs, usernames or paths, so nothing identifying leaves the host.
 *
 * Failure policy: GPU discovery is optional telemetry. A missing binary,
 * timeout, malformed output or any other error yields `{ unknown: true }` and
 * never rejects — a worker must be able to enroll on a GPU-less host. The probe
 * is asynchronous (`execFile`, never `execFileSync`) and hard-bounded so a
 * wedged `nvidia-smi` cannot block the event loop or stall startup.
 */

/** `nvidia-smi` fields in the order the CSV row is parsed. */
const SMI_QUERY_ARGS = [
  '--query-gpu=name,driver_version,memory.total,memory.free',
  '--format=csv,noheader,nounits',
] as const;

/**
 * Default hard bound on one `nvidia-smi` call. Short enough that a wedged
 * driver is indistinguishable from "no GPU" for a worker that samples on a
 * 10 s heartbeat.
 */
export const NVIDIA_SMI_TIMEOUT_MS = 1_500;

export interface GpuProfile {
  vendor: string;
  model: string;
  driver: string;
  totalVramMiB: number;
  freeVramMiB: number;
}

export interface HardwareProfile {
  cpu: { vendor: string; model: string; logicalCores: number };
  gpu: GpuProfile | { unknown: true };
  ram: { totalMiB: number; freeMiB: number };
  /** `${platform()}/${release()}`, e.g. `win32/10.0.26100`. */
  os: string;
  /** Node runtime version, e.g. `v22.19.0`. */
  runtime: string;
}

/** The `node:os` surface the profile needs; injectable for deterministic tests. */
export interface ProfileOs {
  cpus(): Array<{ vendor?: string; model?: string }>;
  totalmem(): number;
  freemem(): number;
  platform(): string;
  release(): string;
}

/** The child handle the async probe needs from `execFile`. */
export interface SmiChild {
  kill(signal?: NodeJS.Signals | number): boolean;
}

/** The command the probe spawns. Injectable so tests can use a real child. */
export interface SmiCommand {
  file: string;
  args: readonly string[];
}

/** Production probe: the vendor tool with the privacy-scoped query. */
const DEFAULT_SMI_COMMAND: SmiCommand = {
  file: 'nvidia-smi',
  args: SMI_QUERY_ARGS,
};

/** The `execFile` options the probe passes (no timeout: the probe owns it). */
export interface SmiExecFileOptions {
  encoding: 'utf8';
  windowsHide: boolean;
  stdio: ['ignore', 'pipe', 'ignore'];
}

/**
 * Low-level `execFile` seam. Injectable so the timeout-kill test can use a
 * fake child instead of spawning a real wedged `nvidia-smi`.
 */
export type SmiExecFile = (
  file: string,
  args: readonly string[],
  options: SmiExecFileOptions,
  callback: (error: Error | null, stdout: string) => void,
) => SmiChild;

export interface ProfileDeps {
  /**
   * Runs `nvidia-smi` and returns its stdout. Tests inject a fixture, a
   * thrower, or a promise that never settles (bounded by
   * `nvidiaSmiTimeoutMs`); the default runs the real async `execFile` probe.
   */
  execSmi?: () => string | Promise<string>;
  /** Low-level child runner for the default probe; defaults to `execFile`. */
  execFileImpl?: SmiExecFile;
  /** Command for the default probe; defaults to `nvidia-smi` + `SMI_QUERY_ARGS`. */
  smiCommand?: SmiCommand;
  /** Hard bound on one probe; defaults to `NVIDIA_SMI_TIMEOUT_MS` (1.5 s). */
  nvidiaSmiTimeoutMs?: number;
  /** OS source; defaults to `node:os`. */
  os?: ProfileOs;
  /** Runtime string; defaults to `process.version`. */
  runtime?: string;
}

const defaultOs: ProfileOs = {
  cpus,
  totalmem,
  freemem,
  platform,
  release,
};

/** Narrows `unknown` to `Error` for the probe's error channel. */
function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

const defaultExecFile: SmiExecFile = (file, args, options, callback) => {
  // `execFile` (not `exec`) avoids a shell, so no user input is interpolated
  // into a command line. The probe enforces the timeout and kills the child
  // itself, so no Node-side `timeout` option is passed here.
  return execFile(file, [...args], options, callback);
};

/**
 * Runs one `nvidia-smi` call asynchronously. On timeout the child is killed
 * with SIGKILL (Node maps it to TerminateProcess on Windows, which cannot be
 * ignored) and the promise rejects with `ETIMEDOUT`. It never uses
 * `execFileSync`, so the event loop keeps turning even if the driver wedges.
 */
function probeNvidiaSmi(
  execFileImpl: SmiExecFile,
  timeoutMs: number,
  command: SmiCommand,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let child: SmiChild | undefined;
    let timer: NodeJS.Timeout | undefined;

    const finish = (error: Error | null, stdout: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (error !== null) {
        reject(error);
      } else {
        resolve(stdout);
      }
    };

    // Arm the timer before spawning so a seam that invokes its callback
    // synchronously still clears this handle (no stray 1.5 s timer).
    timer = setTimeout(() => {
      try {
        child?.kill('SIGKILL');
      } catch {
        // The child may already be gone; the timeout still stands.
      }
      const error: NodeJS.ErrnoException = new Error(
        `${command.file} timed out after ${timeoutMs} ms`,
      );
      error.code = 'ETIMEDOUT';
      finish(error, '');
    }, timeoutMs);
    timer.unref();

    try {
      child = execFileImpl(
        command.file,
        command.args,
        { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
        (error, stdout) => finish(error, stdout),
      );
    } catch (error) {
      finish(asError(error), '');
    }
  });
}

/** Rejects `promise` with `ETIMEDOUT` if it has not settled in `timeoutMs`. */
async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const error: NodeJS.ErrnoException = new Error(
            `hardware probe timed out after ${timeoutMs} ms`,
          );
          error.code = 'ETIMEDOUT';
          reject(error);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

const MIB = 1024 * 1024;

function parseMiB(value: string): number | undefined {
  if (value === '') return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return Math.round(parsed);
}

/**
 * Parses `nvidia-smi --query-gpu=... --format=csv,noheader,nounits` output.
 * Multiple GPUs are ordered by PCI bus id by `nvidia-smi`; the first row is the
 * discrete NVIDIA adapter the worker should advertise. Any malformed non-empty
 * row fails the whole probe rather than reporting a partially understood GPU.
 */
function parseSmiOutput(stdout: string): GpuProfile | { unknown: true } {
  const rows = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  if (rows.length === 0) return { unknown: true };

  let first: GpuProfile | undefined;
  for (const row of rows) {
    const fields = row.split(',').map((field) => field.trim());
    if (fields.length !== 4) return { unknown: true };
    const [model, driver, totalRaw, freeRaw] = fields as [
      string,
      string,
      string,
      string,
    ];
    const totalVramMiB = parseMiB(totalRaw);
    const freeVramMiB = parseMiB(freeRaw);
    if (model === '' || driver === '') return { unknown: true };
    if (totalVramMiB === undefined || freeVramMiB === undefined) {
      return { unknown: true };
    }
    if (first === undefined) {
      first = {
        // Only `nvidia-smi` is probed this slice, so every row is NVIDIA.
        vendor: 'NVIDIA',
        model,
        driver,
        totalVramMiB,
        freeVramMiB,
      };
    }
  }
  return first ?? { unknown: true };
}

async function collectGpu(
  deps: ProfileDeps,
): Promise<GpuProfile | { unknown: true }> {
  const timeoutMs = deps.nvidiaSmiTimeoutMs ?? NVIDIA_SMI_TIMEOUT_MS;

  try {
    // The default probe bounds and kills its own child. An injected `execSmi`
    // is bounded here so a promise that never settles cannot hang a caller.
    const stdout =
      deps.execSmi === undefined
        ? await probeNvidiaSmi(
            deps.execFileImpl ?? defaultExecFile,
            timeoutMs,
            deps.smiCommand ?? DEFAULT_SMI_COMMAND,
          )
        : await withTimeout(Promise.resolve().then(deps.execSmi), timeoutMs);
    return parseSmiOutput(stdout);
  } catch {
    // Missing binary (ENOENT), timeout (ETIMEDOUT), non-zero exit, malformed
    // output — GPU telemetry is optional, so all of them degrade to unknown.
    return { unknown: true };
  }
}

/**
 * CPU, RAM, OS and runtime without touching the GPU. Callers that must not
 * wait for a probe (startup capability reporting) use this and pair it with a
 * placeholder `{ unknown: true }` GPU.
 */
export function collectBaseProfile(
  deps: Pick<ProfileDeps, 'os' | 'runtime'> = {},
): Omit<HardwareProfile, 'gpu'> {
  const os = deps.os ?? defaultOs;
  const cpuList = os.cpus();
  const firstCpu = cpuList[0];

  return {
    cpu: {
      vendor: firstCpu?.vendor !== undefined && firstCpu.vendor !== ''
        ? firstCpu.vendor
        : 'unknown',
      model: firstCpu?.model !== undefined && firstCpu.model !== ''
        ? firstCpu.model
        : 'unknown',
      logicalCores: cpuList.length,
    },
    ram: {
      totalMiB: Math.max(0, Math.round(os.totalmem() / MIB)),
      freeMiB: Math.max(0, Math.round(os.freemem() / MIB)),
    },
    os: `${os.platform()}/${os.release()}`,
    runtime: deps.runtime ?? process.version,
  };
}

/** Collects the host hardware profile. Never rejects. */
export async function collectProfile(
  deps: ProfileDeps = {},
): Promise<HardwareProfile> {
  const gpu = await collectGpu(deps);
  const base = collectBaseProfile(deps);
  return {
    cpu: base.cpu,
    gpu,
    ram: base.ram,
    os: base.os,
    runtime: base.runtime,
  };
}
