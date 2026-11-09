import { Redis } from 'ioredis';
import { config } from '../config.js';

/** One Redis Stream entry with its id and flat field map. */
export interface StreamEntry {
  id: string;
  fields: Record<string, string>;
}

/**
 * Minimal Redis surface used by the control plane. Keeping this narrow makes
 * the in-memory test/dev fallback straightforward and lets later tasks add
 * commands deliberately.
 */
export interface RedisStore {
  get(key: string): Promise<string | null>;
  setWithTtl(key: string, value: string, ttlSeconds: number): Promise<void>;
  /**
   * Atomic `SET key value EX ttl NX`. Returns true only when this caller
   * created the key; used by the scheduler to claim assignment leases.
   */
  setNxWithTtl(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  del(key: string): Promise<void>;
  ttl(key: string): Promise<number>;
  /**
   * `XADD key MAXLEN ~ maxLen * field value ...`; returns the new entry id.
   * Fields are appended in object insertion order.
   */
  xAdd(
    key: string,
    fields: Record<string, string>,
    maxLen: number,
  ): Promise<string>;
  /**
   * `XREAD BLOCK blockMs STREAMS key lastId`; null when the block times out.
   * A `blockMs` of 0 mirrors Redis and waits indefinitely.
   */
  xRead(
    key: string,
    lastId: string,
    blockMs: number,
  ): Promise<StreamEntry[] | null>;
  /**
   * Last entry of a stream (`XREVRANGE key + - COUNT 1`), or null when the
   * stream does not exist. Used by the tokens/complete routes to derive the
   * next contiguous index without replaying the stream.
   */
  xLastEntry(key: string): Promise<StreamEntry | null>;
  /**
   * Bounded key enumeration: ioredis uses `SCAN MATCH pattern COUNT 100` and
   * accumulates the batches; the in-memory fallback supports a single `*`
   * glob (prefix/suffix). Never a `KEYS` call.
   */
  scanKeys(pattern: string): Promise<string[]>;
  ping(): Promise<string>;
  close(): Promise<void>;
}

interface MemoryEntry {
  value: string;
  expiresAtMs: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Compare Redis stream ids (`<milliseconds>-<sequence>`). The in-memory
 * fallback needs the same resume semantics as `XREAD`, where `lastId = '0'`
 * means "from the beginning".
 */
function compareStreamIds(left: string, right: string): number {
  const [leftMs, leftSeq] = left.split('-');
  const [rightMs, rightSeq] = right.split('-');
  const msDelta = Number(leftMs) - Number(rightMs);
  if (msDelta !== 0 && Number.isFinite(msDelta)) {
    return msDelta;
  }
  return Number(leftSeq ?? 0) - Number(rightSeq ?? 0);
}

/**
 * Rejects patterns the in-memory fallback deliberately does not implement
 * (multiple wildcards, `?`), so callers fail loudly instead of silently
 * matching everything or nothing.
 */
function assertSupportedGlob(pattern: string): void {
  const wildcard = pattern.indexOf('*');
  if (
    pattern.includes('?') ||
    (wildcard !== -1 && pattern.indexOf('*', wildcard + 1) !== -1)
  ) {
    throw new TypeError(
      'InMemoryRedis.scanKeys supports a single * wildcard',
    );
  }
}

/** Matches a key against a pattern with at most one `*` (prefix/suffix). */
function globMatches(key: string, pattern: string): boolean {
  const wildcard = pattern.indexOf('*');
  if (wildcard === -1) {
    return key === pattern;
  }
  const prefix = pattern.slice(0, wildcard);
  const suffix = pattern.slice(wildcard + 1);
  return (
    key.length >= prefix.length + suffix.length &&
    key.startsWith(prefix) &&
    key.endsWith(suffix)
  );
}

/**
 * Lightweight TTL map. Used only when Redis cannot be reached outside
 * production so unit/integration suites stay runnable without docker. It is
 * process-local and is never selected in production (see `getRedis`).
 */
class InMemoryRedis implements RedisStore {
  private readonly entries = new Map<string, MemoryEntry>();
  private readonly streams = new Map<string, StreamEntry[]>();
  private streamSequence = 0;

  async get(key: string): Promise<string | null> {
    const entry = this.entries.get(key);
    if (!entry) {
      return null;
    }
    if (entry.expiresAtMs <= Date.now()) {
      this.entries.delete(key);
      return null;
    }
    return entry.value;
  }

  async setWithTtl(
    key: string,
    value: string,
    ttlSeconds: number,
  ): Promise<void> {
    if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
      throw new TypeError('ttlSeconds must be a positive finite number');
    }
    this.entries.set(key, {
      value,
      expiresAtMs: Date.now() + ttlSeconds * 1000,
    });
  }

  async setNxWithTtl(
    key: string,
    value: string,
    ttlSeconds: number,
  ): Promise<boolean> {
    if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
      throw new TypeError('ttlSeconds must be a positive finite number');
    }
    const existing = this.entries.get(key);
    if (existing && existing.expiresAtMs > Date.now()) {
      return false;
    }
    // Check-and-set happens without yielding, so it is atomic in this runtime.
    this.entries.set(key, {
      value,
      expiresAtMs: Date.now() + ttlSeconds * 1000,
    });
    return true;
  }

  async del(key: string): Promise<void> {
    // Redis DEL is type-agnostic: a key may be a string entry or a stream, so
    // both stores must drop it. Leaving the stream behind would make deleted
    // token streams readable through `xRead`/`xLastEntry`.
    this.entries.delete(key);
    this.streams.delete(key);
  }

  async ttl(key: string): Promise<number> {
    const entry = this.entries.get(key);
    if (entry) {
      const remainingMs = entry.expiresAtMs - Date.now();
      if (remainingMs <= 0) {
        this.entries.delete(key);
      } else {
        return Math.ceil(remainingMs / 1000);
      }
    }
    // Streams carry no expiry in this fallback, so a live stream key reports
    // -1 exactly like a Redis key without a TTL; only a key absent from both
    // maps is -2.
    return this.streams.has(key) ? -1 : -2;
  }

  async xAdd(
    key: string,
    fields: Record<string, string>,
    maxLen: number,
  ): Promise<string> {
    if (!Number.isInteger(maxLen) || maxLen <= 0) {
      throw new TypeError('maxLen must be a positive integer');
    }
    this.streamSequence += 1;
    const id = `${Date.now()}-${this.streamSequence}`;
    const entries = this.streams.get(key) ?? [];
    entries.push({ id, fields: { ...fields } });
    if (entries.length > maxLen) {
      entries.splice(0, entries.length - maxLen);
    }
    this.streams.set(key, entries);
    return id;
  }

  async xRead(
    key: string,
    lastId: string,
    blockMs: number,
  ): Promise<StreamEntry[] | null> {
    if (!Number.isInteger(blockMs) || blockMs < 0) {
      throw new TypeError('blockMs must be a non-negative integer');
    }
    const deadline = Date.now() + blockMs;
    while (true) {
      const entries = this.streams.get(key) ?? [];
      const firstIndex = entries.findIndex(
        (entry) => compareStreamIds(entry.id, lastId) > 0,
      );
      if (firstIndex >= 0) {
        return entries.slice(firstIndex).map((entry) => ({
          id: entry.id,
          fields: { ...entry.fields },
        }));
      }
      if (blockMs > 0 && Date.now() >= deadline) {
        return null;
      }
      await sleep(
        blockMs > 0
          ? Math.min(10, Math.max(1, deadline - Date.now()))
          : 10,
      );
    }
  }

  async xLastEntry(key: string): Promise<StreamEntry | null> {
    const entries = this.streams.get(key) ?? [];
    const last = entries[entries.length - 1];
    return last ? { id: last.id, fields: { ...last.fields } } : null;
  }

  async scanKeys(pattern: string): Promise<string[]> {
    assertSupportedGlob(pattern);
    const now = Date.now();
    const keys = new Set<string>();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAtMs <= now) {
        this.entries.delete(key);
        continue;
      }
      if (globMatches(key, pattern)) {
        keys.add(key);
      }
    }
    for (const key of this.streams.keys()) {
      if (globMatches(key, pattern)) {
        keys.add(key);
      }
    }
    return [...keys];
  }

  async ping(): Promise<string> {
    return 'PONG';
  }

  async close(): Promise<void> {
    this.entries.clear();
    this.streams.clear();
  }
}

class IoRedisStore implements RedisStore {
  constructor(private readonly client: Redis) {}

  async get(key: string): Promise<string | null> {
    return this.client.get(key);
  }

  async setWithTtl(
    key: string,
    value: string,
    ttlSeconds: number,
  ): Promise<void> {
    await this.client.set(key, value, 'EX', ttlSeconds);
  }

  async setNxWithTtl(
    key: string,
    value: string,
    ttlSeconds: number,
  ): Promise<boolean> {
    const result = await this.client.set(key, value, 'EX', ttlSeconds, 'NX');
    return result === 'OK';
  }

  async del(key: string): Promise<void> {
    await this.client.del(key);
  }

  async ttl(key: string): Promise<number> {
    return this.client.ttl(key);
  }

  async xAdd(
    key: string,
    fields: Record<string, string>,
    maxLen: number,
  ): Promise<string> {
    if (!Number.isInteger(maxLen) || maxLen <= 0) {
      throw new TypeError('maxLen must be a positive integer');
    }
    const args: Array<string | number> = ['MAXLEN', '~', maxLen, '*'];
    for (const [field, value] of Object.entries(fields)) {
      args.push(field, value);
    }
    const id = await this.client.xadd(key, ...args);
    if (id === null) {
      throw new Error('XADD returned no entry id');
    }
    return String(id);
  }

  async xRead(
    key: string,
    lastId: string,
    blockMs: number,
  ): Promise<StreamEntry[] | null> {
    if (!Number.isInteger(blockMs) || blockMs < 0) {
      throw new TypeError('blockMs must be a non-negative integer');
    }
    const reply = await this.client.xread(
      'BLOCK',
      blockMs,
      'STREAMS',
      key,
      lastId,
    );
    if (reply === null) {
      return null;
    }
    const entries: StreamEntry[] = [];
    for (const [, items] of reply as unknown as Array<
      [string, Array<[string, string[]]>]
    >) {
      for (const [id, flatFields] of items) {
        const fields: Record<string, string> = {};
        for (let index = 0; index + 1 < flatFields.length; index += 2) {
          fields[flatFields[index]!] = flatFields[index + 1]!;
        }
        entries.push({ id, fields });
      }
    }
    return entries.length > 0 ? entries : null;
  }

  async xLastEntry(key: string): Promise<StreamEntry | null> {
    const reply = await this.client.xrevrange(key, '+', '-', 'COUNT', 1);
    if (!reply || reply.length === 0) {
      return null;
    }
    const [id, flatFields] = reply[0]!;
    const fields: Record<string, string> = {};
    for (let index = 0; index + 1 < flatFields.length; index += 2) {
      fields[flatFields[index]!] = flatFields[index + 1]!;
    }
    return { id, fields };
  }

  async scanKeys(pattern: string): Promise<string[]> {
    const keys: string[] = [];
    let cursor = '0';
    do {
      const [nextCursor, batch] = await this.client.scan(
        cursor,
        'MATCH',
        pattern,
        'COUNT',
        100,
      );
      cursor = nextCursor;
      keys.push(...batch);
    } while (cursor !== '0');
    return keys;
  }

  async ping(): Promise<string> {
    return this.client.ping();
  }

  async close(): Promise<void> {
    try {
      await this.client.quit();
    } catch {
      this.client.disconnect();
    }
  }
}

let storePromise: Promise<RedisStore> | null = null;
let readerPromise: Promise<RedisStore> | null = null;
let usingMemoryFallback = false;

/**
 * ioredis is the production path. The fallback is opt-in only outside
 * production; `REDIS_ALLOW_MEMORY_FALLBACK=false` forces a hard failure even
 * in tests, and production never falls back.
 */
function memoryFallbackAllowed(): boolean {
  if (process.env.REDIS_ALLOW_MEMORY_FALLBACK === 'false') {
    return false;
  }
  return process.env.NODE_ENV !== 'production';
}

interface ConnectIoredisOptions {
  commandTimeout?: number;
}

async function connectIoredis(
  options: ConnectIoredisOptions = {},
): Promise<RedisStore> {
  const client = new Redis(config.REDIS_URL, {
    ...options,
    lazyConnect: true,
    connectTimeout: 1000,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    retryStrategy: () => null,
  });
  // Errors are surfaced through connect/ping below; without a listener ioredis
  // emits an unhandled 'error' event when the server is down.
  client.on('error', () => undefined);

  try {
    await client.connect();
    await client.ping();
    return new IoRedisStore(client);
  } catch (error) {
    client.disconnect();
    throw error;
  }
}

/** Lazily connects to Redis; the worker routes are the only consumers today. */
export async function getRedis(): Promise<RedisStore> {
  if (!storePromise) {
    storePromise = connectIoredis().catch((error: unknown) => {
      if (!memoryFallbackAllowed()) {
        storePromise = null;
        throw new Error(
          `Redis unavailable at ${config.REDIS_URL}; refusing in-memory fallback`,
          { cause: error },
        );
      }
      usingMemoryFallback = true;
      console.warn(
        `[redis] unavailable at ${config.REDIS_URL}; using in-memory fallback ` +
          '(test/dev only, process-local, not durable)',
      );
      return new InMemoryRedis();
    });
  }
  return storePromise;
}

/**
 * ioredis gives up on a single command after this long. Token reads block for
 * `TOKEN_STREAM_READ_TIMEOUT_MS` (500 ms, defined in `jobs/tokenStream.ts`), so
 * this leaves a margin for the block-timeout reply while still bounding a
 * half-open socket that would otherwise leave `XREAD BLOCK` pending past the
 * stage deadline and stall iterator finalization. The constant is duplicated
 * to avoid a client <-> tokenStream import cycle.
 */
const STREAM_READER_COMMAND_TIMEOUT_MS = 1_500;

/**
 * Dedicated connection for blocking `XREAD` calls.
 *
 * A blocked read monopolizes its ioredis connection, so using the shared store
 * would queue every heartbeat, cancel and `XADD` behind it. This connection is
 * only ever handed to `StreamTokenExecutor` for `xRead`; all other commands
 * stay on `getRedis()`.
 *
 * In-memory mode must return the same store as `getRedis()`: streams live in
 * that instance's maps, and a second `InMemoryRedis` would silently read
 * nothing.
 */
export async function getStreamReader(): Promise<RedisStore> {
  if (usingMemoryFallback) {
    // One store: streams are process-local maps. Deliberately not memoized in
    // `readerPromise`, which must never own the store's lifetime.
    return getRedis();
  }
  if (readerPromise) {
    return readerPromise;
  }

  const attempt = connectIoredis({
    commandTimeout: STREAM_READER_COMMAND_TIMEOUT_MS,
  }).catch(async (error: unknown) => {
    if (usingMemoryFallback) {
      // `getRedis()` fell back while this connect was in flight; share its
      // in-memory store so reads see the same maps as writes.
      return getRedis();
    }
    if (!memoryFallbackAllowed()) {
      throw new Error(
        `Redis stream reader unavailable at ${config.REDIS_URL}; ` +
          'refusing in-memory fallback',
        { cause: error },
      );
    }
    // Let the store make the fallback decision (the reader may be the first
    // caller). Adopt its store only when it actually fell back: returning a
    // live shared connection here would memoize it as the reader and silently
    // restore blocking-on-shared behaviour for the rest of the process.
    const shared = await getRedis();
    if (usingMemoryFallback) {
      return shared;
    }
    throw new Error(
      `Redis stream reader unavailable at ${config.REDIS_URL}; ` +
        'refusing to share the store connection',
      { cause: error },
    );
  });

  readerPromise = attempt;
  try {
    const reader = await attempt;
    if (usingMemoryFallback) {
      // Never memoize the aliased in-memory store: closeStreamReader() must
      // not own a connection that `getRedis()` still exposes.
      readerPromise = null;
    }
    return reader;
  } catch (error) {
    // Do not memoize a failed attempt; the next call retries.
    readerPromise = null;
    throw error;
  }
}

/** True when the process is using the in-memory fallback. */
export function isUsingMemoryRedis(): boolean {
  return usingMemoryFallback;
}

/** Closes the blocking-read connection; safe to call repeatedly. */
export async function closeStreamReader(): Promise<void> {
  const pending = readerPromise;
  readerPromise = null;
  if (!pending) {
    return;
  }
  try {
    const reader = await pending;
    if (usingMemoryFallback) {
      // In memory mode the reader aliases the shared store. `closeRedis()`
      // owns that instance; closing it here would clear maps that other
      // `getRedis()` callers still use.
      return;
    }
    await reader.close();
  } catch {
    // The connection failed earlier; nothing to close.
  }
}

/** Closes the reader first, then the shared store; safe to call repeatedly. */
export async function closeRedis(): Promise<void> {
  await closeStreamReader();
  const pending = storePromise;
  storePromise = null;
  usingMemoryFallback = false;
  if (!pending) {
    return;
  }
  try {
    const store = await pending;
    await store.close();
  } catch {
    // The connection failed earlier; nothing to close.
  }
}
