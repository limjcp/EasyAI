import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createModelCache } from '../src/modelCache.js';

/**
 * Content-addressed GGUF cache tests (native worker app, Task 2).
 *
 * These pin the Review Focus guarantees: a corrupt or tampered GGUF is detected
 * at store time and leaves no residue in the cache, and no file is ever
 * admitted without the expected manifest SHA-256. All files are tiny local
 * fixtures under the OS temp dir; nothing is downloaded.
 */

const MIB = 2 ** 20;
const SIZE = 4_096;

let root: string;
let cacheDir: string;
let stagingDir: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'easyai-model-cache-'));
  cacheDir = path.join(root, 'cache');
  stagingDir = path.join(root, 'stage');
  await mkdir(stagingDir, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Distinct fake GGUF bytes: magic header plus a repeated seed byte. */
function modelBytes(seed: number, size = SIZE): Buffer {
  const bytes = Buffer.alloc(size, seed & 0xff);
  bytes.write('GGUF', 0, 'ascii');
  return bytes;
}

async function stage(name: string, bytes: Buffer): Promise<string> {
  const file = path.join(stagingDir, name);
  await writeFile(file, bytes);
  return file;
}

function cachePath(sha: string): string {
  return path.join(cacheDir, 'sha256', sha);
}

describe('createModelCache', () => {
  it('validates its construction arguments', () => {
    expect(() => createModelCache('', 1024)).toThrow(TypeError);
    expect(() => createModelCache('   ', 1024)).toThrow(TypeError);
    expect(() => createModelCache(cacheDir, -1)).toThrow(TypeError);
    expect(() => createModelCache(cacheDir, Number.NaN)).toThrow(TypeError);
    expect(() => createModelCache(cacheDir, 1.5)).toThrow(TypeError);
  });

  it('stores a verified GGUF and resolves it by hash', async () => {
    const bytes = modelBytes(0xa1);
    const sha = sha256(bytes);
    const staged = await stage('model.gguf', bytes);
    const cache = createModelCache(cacheDir, 10 * MIB);

    const stored = await cache.store(staged, sha);

    expect(stored).toBe(cachePath(sha));
    expect(await readFile(stored)).toEqual(bytes);
    expect(cache.resolve(sha)).toBe(stored);
    // The manifest hash is case-insensitive when it is valid lowercase hex.
    expect(cache.resolve(sha.toUpperCase())).toBe(stored);
    // Storing never consumes the caller's staged download.
    expect(existsSync(staged)).toBe(true);
  });

  it('is idempotent for a hash that is already cached', async () => {
    const bytes = modelBytes(0xa2);
    const sha = sha256(bytes);
    const staged = await stage('model.gguf', bytes);
    const cache = createModelCache(cacheDir, 10 * MIB);

    const first = await cache.store(staged, sha);
    const second = await cache.store(staged, sha);

    expect(second).toBe(first);
    expect(await readdir(path.join(cacheDir, 'sha256'))).toEqual([sha]);
  });

  it('rejects a corrupt file without admitting it or leaving residue', async () => {
    const corrupt = modelBytes(0xb1);
    const expected = sha256(modelBytes(0xb2));
    const staged = await stage('corrupt.gguf', corrupt);
    const cache = createModelCache(cacheDir, 10 * MIB);

    await expect(cache.store(staged, expected)).rejects.toThrow(
      /SHA-256 mismatch/i,
    );

    expect(cache.resolve(expected)).toBeUndefined();
    expect(existsSync(cachePath(expected))).toBe(false);
    // The staging directory is removed in `finally`, even on mismatch.
    expect(await readdir(path.join(cacheDir, 'sha256'))).toEqual([]);
    expect(existsSync(staged)).toBe(true);
  });

  it('rejects a tampered GGUF at store time and removes the temp file', async () => {
    const clean = modelBytes(0xc1);
    const sha = sha256(clean);
    const tampered = Buffer.from(clean);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    const staged = await stage('tampered.gguf', tampered);
    const cache = createModelCache(cacheDir, 10 * MIB);

    await expect(cache.store(staged, sha)).rejects.toThrow(
      /SHA-256 mismatch/i,
    );

    expect(cache.resolve(sha)).toBeUndefined();
    expect(existsSync(cachePath(sha))).toBe(false);
    expect(await readdir(path.join(cacheDir, 'sha256'))).toEqual([]);
  });

  it('never admits a file without the expected SHA-256', async () => {
    const bytes = modelBytes(0xd1);
    const sha = sha256(bytes);
    const staged = await stage('model.gguf', bytes);
    const cache = createModelCache(cacheDir, 10 * MIB);

    const invalid: Array<string | undefined> = [
      undefined,
      '',
      '   ',
      'not-a-hash',
      sha.slice(0, 63),
      `${sha}0`,
      'z'.repeat(64),
    ];
    for (const value of invalid) {
      await expect(
        cache.store(staged, value as unknown as string),
      ).rejects.toThrow(/SHA-256/i);
    }

    const entries = await readdir(path.join(cacheDir, 'sha256')).catch(
      () => [] as string[],
    );
    expect(entries).toEqual([]);
    expect(cache.resolve(sha)).toBeUndefined();

    // Anonymous admission was refused, but a valid manifest hash still works.
    await expect(cache.store(staged, sha)).resolves.toBe(cachePath(sha));
  });

  it('evicts the least recently used model when the quota is exceeded', async () => {
    const cache = createModelCache(cacheDir, 2 * SIZE);
    const bytesA = modelBytes(0xe1);
    const bytesB = modelBytes(0xe2);
    const bytesC = modelBytes(0xe3);
    const shaA = sha256(bytesA);
    const shaB = sha256(bytesB);
    const shaC = sha256(bytesC);

    await cache.store(await stage('a.gguf', bytesA), shaA);
    await cache.store(await stage('b.gguf', bytesB), shaB);

    // B is older than A even though both fit; A is "used" via resolve.
    const pathB = cachePath(shaB);
    const old = new Date(Date.now() - 60 * 60 * 1_000);
    await utimes(pathB, old, old);
    const pathA = cache.resolve(shaA)!;
    expect(pathA).toBe(cachePath(shaA));

    await cache.store(await stage('c.gguf', bytesC), shaC);

    expect(cache.resolve(shaB)).toBeUndefined();
    expect(cache.resolve(shaA)).toBe(pathA);
    expect(cache.resolve(shaC)).toBe(cachePath(shaC));
    const entries = await readdir(path.join(cacheDir, 'sha256'));
    expect(entries.sort()).toEqual([shaA, shaC].sort());
  });

  it('refuses a model larger than the whole quota', async () => {
    const cache = createModelCache(cacheDir, 1_024);
    const bytes = modelBytes(0xf1, 2_048);
    const sha = sha256(bytes);
    const staged = await stage('too-big.gguf', bytes);

    await expect(cache.store(staged, sha)).rejects.toThrow(/quota/i);

    expect(cache.resolve(sha)).toBeUndefined();
    const entries = await readdir(path.join(cacheDir, 'sha256')).catch(
      () => [] as string[],
    );
    expect(entries).toEqual([]);
  });

  it('prunes stale temporary staging directories but keeps active ones', async () => {
    const cache = createModelCache(cacheDir, 10 * MIB);
    const shaDir = path.join(cacheDir, 'sha256');
    const stale = path.join(shaDir, '.tmp-stale');
    const active = path.join(shaDir, '.tmp-active');
    await mkdir(stale, { recursive: true });
    await mkdir(active, { recursive: true });
    await writeFile(path.join(stale, `${'a'.repeat(64)}.gguf`), 'partial');
    await writeFile(path.join(active, `${'b'.repeat(64)}.gguf`), 'partial');
    const old = new Date(Date.now() - 48 * 60 * 60 * 1_000);
    await utimes(stale, old, old);

    await cache.prune();

    expect(existsSync(stale)).toBe(false);
    expect(existsSync(active)).toBe(true);
  });

  it('resolves only fully stored files, never invalid hashes or temp files', async () => {
    const cache = createModelCache(cacheDir, 10 * MIB);
    expect(cache.resolve('')).toBeUndefined();
    expect(cache.resolve('not-a-hash')).toBeUndefined();
    expect(cache.resolve('../escape')).toBeUndefined();
    expect(cache.resolve('0'.repeat(64))).toBeUndefined();

    // A file inside an in-progress staging directory is not resolvable.
    const bytes = modelBytes(0x11);
    const sha = sha256(bytes);
    const tempDir = path.join(cacheDir, 'sha256', '.tmp-in-progress');
    await mkdir(tempDir, { recursive: true });
    await writeFile(path.join(tempDir, `${sha}.gguf`), bytes);

    expect(cache.resolve(sha)).toBeUndefined();
  });
});
