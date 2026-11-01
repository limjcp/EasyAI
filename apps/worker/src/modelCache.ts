import { statSync, utimesSync, type Stats } from 'node:fs';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  stat,
  utimes,
} from 'node:fs/promises';
import path from 'node:path';
import { verifyGgufModel } from './backend.js';

/**
 * Content-addressed GGUF model cache (native worker app, Task 2).
 *
 * Layout: `<cacheDir>/sha256/<hex>` where `<hex>` is the lowercase SHA-256 from
 * the already-trusted manifest. Admission is verify-before-rename: the staged
 * download is copied into a private temp directory inside the cache, checked
 * through `verifyGgufModel` (which hashes `MODEL_DIR/<sha>.gguf`), and only
 * then renamed into place. A corrupt, tampered, or anonymous file therefore
 * never becomes resolvable, and the temp directory is removed even on failure.
 *
 * Quota is enforced by LRU eviction in `prune()` (falling back from atime to
 * mtime, because Windows often does not update atime on read). `resolve()`
 * refreshes the access time so a model that is actually loaded stays hot, and
 * `store()` prunes after every admission so the cache cannot grow past its
 * quota between explicit prune calls. A model larger than the whole quota is
 * refused up front rather than admitted and immediately evicted.
 */

/** Directory name under `cacheDir`; also the content-address space name. */
const SHA256_DIR = 'sha256';

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** Prefix for private staging directories; never resolvable, always pruned. */
const TEMP_PREFIX = '.tmp-';

/**
 * A crashed `store()` leaves a temp dir behind; prune reclaims it after this.
 * Kept generous so an in-flight copy of a very large GGUF (whose directory
 * mtime stops advancing once the temp file exists) is never reclaimed.
 */
const STALE_TEMP_MS = 24 * 60 * 60 * 1_000;

export interface ModelCache {
  /**
   * Absolute path of a fully stored model, or `undefined` when the hash is
   * unknown/invalid or the entry is incomplete. Never returns a temp path.
   */
  resolve(sha256: string): string | undefined;
  /**
   * Verifies `stagedPath` against the manifest `expectedSha256` and atomically
   * admits it. Resolves to the cached path. Rejects (admitting nothing) when
   * the hash is missing/invalid, the bytes do not match, or the file cannot
   * fit within the quota.
   */
  store(stagedPath: string, expectedSha256: string): Promise<string>;
  /** Enforces the byte quota by evicting least-recently-used models. */
  prune(): Promise<void>;
}

/** Lowercases and validates a manifest hash; `null` means "not admissible". */
function normalizeSha256(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const sha = value.trim().toLowerCase();
  return SHA256_PATTERN.test(sha) ? sha : null;
}

export function createModelCache(
  cacheDir: string,
  quotaBytes: number,
): ModelCache {
  if (typeof cacheDir !== 'string' || cacheDir.trim().length === 0) {
    throw new TypeError('createModelCache requires a cache directory');
  }
  if (
    typeof quotaBytes !== 'number' ||
    !Number.isSafeInteger(quotaBytes) ||
    quotaBytes < 0
  ) {
    throw new TypeError('createModelCache requires a non-negative byte quota');
  }
  const root = path.join(cacheDir, SHA256_DIR);

  async function prune(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      throw error;
    }

    const now = Date.now();
    let total = 0;
    const entries: Array<{ file: string; size: number; lastUsed: number }> = [];
    for (const name of names) {
      const file = path.join(root, name);
      if (name.startsWith(TEMP_PREFIX)) {
        // Only a crashed store can leave one of these behind. The window is
        // far longer than any real copy, so an in-flight store is never
        // reclaimed (a directory's mtime stops advancing during the copy).
        try {
          const info = await stat(file);
          if (now - info.mtimeMs > STALE_TEMP_MS) {
            await rm(file, { recursive: true, force: true });
          }
        } catch {
          // Raced with another prune or with store()'s own cleanup.
        }
        continue;
      }
      if (!SHA256_PATTERN.test(name)) {
        continue;
      }
      try {
        const info = await stat(file);
        if (!info.isFile()) {
          continue;
        }
        entries.push({
          file,
          size: info.size,
          lastUsed: Math.max(info.atimeMs, info.mtimeMs),
        });
        total += info.size;
      } catch {
        // Raced away between readdir and stat.
      }
    }
    if (total <= quotaBytes) {
      return;
    }

    // Oldest first; path order breaks millisecond ties deterministically.
    entries.sort(
      (left, right) =>
        left.lastUsed - right.lastUsed ||
        (left.file < right.file ? -1 : left.file > right.file ? 1 : 0),
    );
    for (const entry of entries) {
      if (total <= quotaBytes) {
        break;
      }
      try {
        await rm(entry.file, { force: true });
        total -= entry.size;
      } catch {
        // Another prune already removed it; requeue nothing.
      }
    }
  }

  function resolve(sha256: string): string | undefined {
    const sha = normalizeSha256(sha256);
    if (sha === null) {
      return undefined;
    }
    const file = path.join(root, sha);
    let info: Stats;
    try {
      info = statSync(file);
    } catch {
      return undefined;
    }
    if (!info.isFile()) {
      return undefined;
    }
    // LRU hint only: failure to update atime must never hide a stored model.
    try {
      utimesSync(file, new Date(), info.mtime);
    } catch {
      // Read-only or exotic filesystem; mtime still orders the entry.
    }
    return file;
  }

  async function store(
    stagedPath: string,
    expectedSha256: string,
  ): Promise<string> {
    const sha = normalizeSha256(expectedSha256);
    if (sha === null) {
      // No anonymous admission: the manifest hash is the only address.
      throw new TypeError(
        'model cache store requires the expected SHA-256 from the manifest',
      );
    }
    if (typeof stagedPath !== 'string' || stagedPath.trim().length === 0) {
      throw new TypeError('model cache store requires a staged file path');
    }

    let size: number;
    try {
      const info = await stat(stagedPath);
      if (!info.isFile()) {
        throw new Error('not a regular file');
      }
      size = info.size;
    } catch {
      throw new Error('staged model file is missing or unreadable');
    }
    if (size > quotaBytes) {
      throw new Error(
        `staged model exceeds the cache quota of ${String(quotaBytes)} bytes`,
      );
    }

    await mkdir(root, { recursive: true });
    const tempDir = await mkdtemp(path.join(root, TEMP_PREFIX));
    const tempFile = path.join(tempDir, `${sha}.gguf`);
    const target = path.join(root, sha);
    try {
      try {
        await copyFile(stagedPath, tempFile);
      } catch {
        throw new Error('staged model file could not be copied');
      }
      // verifyGgufModel hashes `MODEL_DIR/<sha>.gguf` and fails closed on a
      // mismatch. The private temp dir is the only place the expected hash can
      // appear in a filename before the bytes have been checked.
      await verifyGgufModel({ modelDir: tempDir, ggufSha256: sha });
      // Same filesystem, so this rename is the admission point: either the
      // whole verified file appears under the content address or nothing does.
      await rename(tempFile, target);
      // Newly stored bytes are the most recently used entry.
      await utimes(target, new Date(), new Date()).catch(() => {
        // LRU hint only.
      });
    } finally {
      // Detected-before-admission files, and normal post-rename leftovers,
      // must never remain in the cache dir.
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }

    await prune();
    return target;
  }

  return { resolve, store, prune };
}
