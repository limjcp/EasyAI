import { cpus } from 'node:os';
import { describe, expect, it } from 'vitest';
import { collectProfile } from '../src/profile.js';

/**
 * Hardware-profile tests (native worker app, Task 1).
 *
 * `nvidia-smi` is injected through `ProfileDeps.execSmi` so no test depends on
 * the host GPU: absent binary, malformed output and multi-GPU fixtures all run
 * deterministically. CPU/RAM/OS come from the real `node:os` module except in
 * the injected-`os` test, which pins those values too.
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
  it('reports { unknown: true } when nvidia-smi is missing, without throwing', () => {
    expect(() => collectProfile({ execSmi: () => { throw enoent(); } })).not.toThrow();
    const profile = collectProfile({ execSmi: () => { throw enoent(); } });
    expect(profile.gpu).toEqual({ unknown: true });
  });

  it('reports { unknown: true } when nvidia-smi times out', () => {
    const profile = collectProfile({
      execSmi: () => {
        throw timeoutError();
      },
    });
    expect(profile.gpu).toEqual({ unknown: true });
  });

  it('parses a single-GPU nvidia-smi row', () => {
    const profile = collectProfile({ execSmi: () => FIXTURE_SMI_ONE_GPU });
    expect(profile.gpu).toEqual({
      vendor: 'NVIDIA',
      model: 'NVIDIA GeForce RTX 5060 Ti',
      driver: '595.71.05',
      totalVramMiB: 16_384,
      freeVramMiB: 15_000,
    });
  });

  it('uses the first discrete GPU when several are present', () => {
    const q = collectProfile({ execSmi: () => FIXTURE_SMI_TWO_GPUS });
    expect(q.gpu).toEqual({
      vendor: 'NVIDIA',
      model: 'NVIDIA GeForce RTX 5060 Ti',
      driver: '595.71.05',
      totalVramMiB: 16_384,
      freeVramMiB: 15_000,
    });
    expect(q.cpu.logicalCores).toBe(cpus().length);
  });

  it('reports { unknown: true } on unparseable output', () => {
    const garbled = collectProfile({
      execSmi: () => 'not, a, valid, row, with, extra, fields',
    });
    expect(garbled.gpu).toEqual({ unknown: true });

    const nonNumericMemory = collectProfile({
      execSmi: () => 'NVIDIA GeForce RTX 5060 Ti, 595.71.05, [N/A], [N/A]',
    });
    expect(nonNumericMemory.gpu).toEqual({ unknown: true });
  });

  it('reports { unknown: true } on empty output', () => {
    expect(collectProfile({ execSmi: () => '' }).gpu).toEqual({
      unknown: true,
    });
    expect(collectProfile({ execSmi: () => '  \r\n\r\n ' }).gpu).toEqual({
      unknown: true,
    });
  });

  it('fills CPU, RAM, OS and runtime from the injected os module', () => {
    const profile = collectProfile({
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

  it('defaults CPU vendor/model when os.cpus() has no entries', () => {
    const profile = collectProfile({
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

  it('uses the real host OS, runtime and RAM values by default', () => {
    const profile = collectProfile({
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
});
