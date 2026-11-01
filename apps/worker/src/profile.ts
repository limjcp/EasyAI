import { execFileSync } from 'node:child_process';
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
 * never throws — a worker must be able to enroll on a GPU-less host.
 */

/** `nvidia-smi` fields in the order the CSV row is parsed. */
const SMI_QUERY_ARGS = [
  '--query-gpu=name,driver_version,memory.total,memory.free',
  '--format=csv,noheader,nounits',
] as const;

/** Hard bound on the `nvidia-smi` call so a wedged driver cannot stall enroll. */
const SMI_TIMEOUT_MS = 5_000;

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

export interface ProfileDeps {
  /**
   * Runs `nvidia-smi` and returns its stdout. Tests inject a fixture or a
   * thrower; the default shells out with a 5 s timeout.
   */
  execSmi?: () => string;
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

/**
 * Default GPU probe. `execFileSync` (not `exec`) avoids a shell, so no user
 * input is ever interpolated into a command line, and enforces the timeout.
 */
function defaultExecSmi(): string {
  return execFileSync('nvidia-smi', [...SMI_QUERY_ARGS], {
    encoding: 'utf8',
    timeout: SMI_TIMEOUT_MS,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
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

function collectGpu(execSmi: () => string): GpuProfile | { unknown: true } {
  try {
    return parseSmiOutput(execSmi());
  } catch {
    // Missing binary (ENOENT), timeout (ETIMEDOUT), non-zero exit, parse
    // throw — GPU telemetry is optional, so all of them degrade to unknown.
    return { unknown: true };
  }
}

/** Collects the host hardware profile. Never throws. */
export function collectProfile(deps: ProfileDeps = {}): HardwareProfile {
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
    gpu: collectGpu(deps.execSmi ?? defaultExecSmi),
    ram: {
      totalMiB: Math.max(0, Math.round(os.totalmem() / MIB)),
      freeMiB: Math.max(0, Math.round(os.freemem() / MIB)),
    },
    os: `${os.platform()}/${os.release()}`,
    runtime: deps.runtime ?? process.version,
  };
}
