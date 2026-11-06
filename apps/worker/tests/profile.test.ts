import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { cpus, tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  collectProfile,
  type SmiExecFileOptions,
} from '../src/profile.js';

/**
 * Hardware-profile tests (native worker app, Task 1; async probe, Task 2).
 *
 * `nvidia-smi` is injected through `ProfileDeps.execSmi` so no test depends on
 * the host GPU: absent binary, malformed output and multi-GPU fixtures all run
 * deterministically. CPU/RAM/OS come from the real `node:os` module except in
 * the injected-`os` test, which pins those values too.
 *
 * The probe is asynchronous and bounded: a child whose callback never fires
 * resolves as "no GPU" after `nvidiaSmiTimeoutMs`, and the real `execFile`
 * path is proven against a real long-running Node child — the test observes
 * that pid disappear from the OS process table after the timeout kill.
 */

const FIXTURE_SMI_ONE_GPU = [
  'NVIDIA GeForce RTX 5060 Ti, 595.71.05, 16384, 15000',
].join('\n');

const FIXTURE_SMI_TWO_GPUS = [
  'NVIDIA GeForce RTX 5060 Ti, 595.71.05, 16384, 15000',
  'NVIDIA GeForce RTX 3060, 595.71.05, 12288, 11000',
].join('\n');

function enoent(): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(
    'spawn nvidia-smi ENOENT',
  );
  error.code = 'ENOENT';
  return error;
}

function timeoutError(): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error('nvidia-smi timed out');
  error.code = 'ETIMEDOUT';
  return error;
}

describe('collectProfile', () => {
  it('reports { unknown: true } when nvidia-smi is missing, without throwing', async () => {
    const probe = collectProfile({
      execSmi: () => {
        throw enoent();
      },
    });
    await expect(probe).resolves.toBeDefined();
    const profile = await probe;
    expect(profile.gpu).toEqual({ unknown: true });
  });

  it('reports { unknown: true } when nvidia-smi times out', async () => {
    const profile = await collectProfile({
      execSmi: () => {
        throw timeoutError();
      },
    });
    expect(profile.gpu).toEqual({ unknown: true });
  });

  it('parses a single-GPU nvidia-smi row', async () => {
    const profile = await collectProfile({
      execSmi: () => FIXTURE_SMI_ONE_GPU,
    });
    expect(profile.gpu).toEqual({
      vendor: 'NVIDIA',
      model: 'NVIDIA GeForce RTX 5060 Ti',
      driver: '595.71.05',
      totalVramMiB: 16_384,
      freeVramMiB: 15_000,
    });
  });

  it('uses the first discrete GPU when several are present', async () => {
    const q = await collectProfile({ execSmi: () => FIXTURE_SMI_TWO_GPUS });
    expect(q.gpu).toEqual({
      vendor: 'NVIDIA',
      model: 'NVIDIA GeForce RTX 5060 Ti',
      driver: '595.71.05',
      totalVramMiB: 16_384,
      freeVramMiB: 15_000,
    });
    expect(q.cpu.logicalCores).toBe(cpus().length);
  });

  it('reports { unknown: true } on unparseable output', async () => {
    const garbled = await collectProfile({
      execSmi: () => 'not, a, valid, row, with, extra, fields',
    });
    expect(garbled.gpu).toEqual({ unknown: true });

    const nonNumericMemory = await collectProfile({
      execSmi: () => 'NVIDIA GeForce RTX 5060 Ti, 595.71.05, [N/A], [N/A]',
    });
    expect(nonNumericMemory.gpu).toEqual({ unknown: true });
  });

  it('reports { unknown: true } on empty output', async () => {
    expect((await collectProfile({ execSmi: () => '' })).gpu).toEqual({
      unknown: true,
    });
    expect(
      (await collectProfile({ execSmi: () => '  \r\n\r\n ' })).gpu,
    ).toEqual({ unknown: true });
  });

  it('fills CPU, RAM, OS and runtime from the injected os module', async () => {
    const profile = await collectProfile({
      execSmi: () => {
        throw enoent();
      },
      os: {
        cpus: () => [
          { vendor: 'GenuineIntel', model: 'Intel(R) Core(TM) i9-14900K' },
          { vendor: 'GenuineIntel', model: 'Intel(R) Core(TM) i9-14900K' },
          { vendor: 'GenuineIntel', model: 'Intel(R) Core(TM) i9-14900K' },
        ],
        totalmem: () => 64 * 1024 * 1024 * 1024,
        freemem: () => 32 * 1024 * 1024 * 1024,
        platform: () => 'win32',
        release: () => '10.0.26100',
      },
      runtime: 'v22.19.0',
    });

    expect(profile.cpu).toEqual({
      vendor: 'GenuineIntel',
      model: 'Intel(R) Core(TM) i9-14900K',
      logicalCores: 3,
    });
    expect(profile.ram).toEqual({ totalMiB: 65_536, freeMiB: 32_768 });
    expect(profile.os).toBe('win32/10.0.26100');
    expect(profile.runtime).toBe('v22.19.0');
  });

  it('defaults CPU vendor/model when os.cpus() has no entries', async () => {
    const profile = await collectProfile({
      execSmi: () => {
        throw enoent();
      },
      os: {
        cpus: () => [],
        totalmem: () => 0,
        freemem: () => 0,
        platform: () => 'linux',
        release: () => '6.8.0',
      },
      runtime: 'v20.19.0',
    });
    expect(profile.cpu).toEqual({
      vendor: 'unknown',
      model: 'unknown',
      logicalCores: 0,
    });
    expect(profile.ram).toEqual({ totalMiB: 0, freeMiB: 0 });
  });

  it('uses the real host OS, runtime and RAM values by default', async () => {
    const profile = await collectProfile({
      execSmi: () => {
        throw enoent();
      },
    });
    expect(profile.cpu.logicalCores).toBe(cpus().length);
    expect(profile.os).toContain('/');
    expect(profile.runtime).toMatch(/^v\d+\./);
    expect(profile.ram.totalMiB).toBeGreaterThan(0);
    expect(profile.ram.freeMiB).toBeGreaterThanOrEqual(0);
  });

  it('resolves without a GPU when nvidia-smi never exits', async () => {
    const started = Date.now();
    const profile = await collectProfile({
      nvidiaSmiTimeoutMs: 50,
      // The async child never invokes its callback: this is the wedged
      // nvidia-smi path, not a synchronous throw that the old parser hid.
      execFileImpl: () => ({ kill: () => true }),
    });
    expect('unknown' in profile.gpu).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('terminates a real child process when the nvidia-smi probe times out', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'easyai-smi-kill-'));
    const pidFile = path.join(dir, 'pid');
    // Long-running real child: it records its pid, then sleeps far past the
    // probe timeout. `smiCommand` swaps nvidia-smi for this Node process.
    const script = [
      "require('node:fs').writeFileSync(",
      JSON.stringify(pidFile),
      ', String(process.pid));',
      'setTimeout(() => {}, 10000);',
    ].join('');

    try {
      let seenOptions: SmiExecFileOptions | undefined;
      const started = Date.now();
      const profile = await collectProfile({
        nvidiaSmiTimeoutMs: 1_000,
        smiCommand: { file: process.execPath, args: ['-e', script] },
        // Keep the real child/real execFile path, but observe the spawn
        // options the production probe passes.
        execFileImpl: (file, args, options, callback) => {
          seenOptions = options;
          return execFile(file, [...args], options, callback);
        },
      });

      expect('unknown' in profile.gpu).toBe(true);
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(seenOptions).toMatchObject({
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      // The probe owns the bound (its timer kills the child), so the spawn
      // itself carries no second `timeout` option.
      expect(seenOptions).not.toHaveProperty('timeout');

      // The child wrote its pid before sleeping.
      let pid: number | undefined;
      const readDeadline = Date.now() + 1_000;
      while (pid === undefined && Date.now() < readDeadline) {
        try {
          pid = Number((await readFile(pidFile, 'utf8')).trim());
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }
      expect(pid).toBeDefined();
      expect(Number.isInteger(pid) && pid! > 0).toBe(true);

      // Real termination, observed through the OS process table: the probe's
      // SIGKILL/TerminateProcess must leave no live process behind.
      let alive = true;
      const killDeadline = Date.now() + 3_000;
      while (alive && Date.now() < killDeadline) {
        try {
          process.kill(pid!, 0);
          await new Promise((resolve) => setTimeout(resolve, 25));
        } catch {
          alive = false;
        }
      }
      expect(alive).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
