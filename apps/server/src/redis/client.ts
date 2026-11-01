import { Redis } from 'ioredis';
import { config } from '../config.js';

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
  ping(): Promise<string>;
  close(): Promise<void>;
}

interface MemoryEntry {
  value: string;
  expiresAtMs: number;
}

/**
 * Lightweight TTL map. Used only when Redis cannot be reached outside
 * production so unit/integration suites stay runnable without docker. It is
 * process-local and is never selected in production (see `getRedis`).
 */
class InMemoryRedis implements RedisStore {
  private readonly entries = new Map<string, MemoryEntry>();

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
    this.entries.delete(key);
  }

  async ttl(key: string): Promise<number> {
    const entry = this.entries.get(key);
    if (!entry) {
      return -2;
    }
    const remainingMs = entry.expiresAtMs - Date.now();
    if (remainingMs <= 0) {
      this.entries.delete(key);
      return -2;
    }
    return Math.ceil(remainingMs / 1000);
  }

  async ping(): Promise<string> {
    return 'PONG';
  }

  async close(): Promise<void> {
    this.entries.clear();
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

async function connectIoredis(): Promise<RedisStore> {
  const client = new Redis(config.REDIS_URL, {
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

/** True when the process is using the in-memory fallback. */
export function isUsingMemoryRedis(): boolean {
  return usingMemoryFallback;
}

/** Closes the shared connection; safe to call repeatedly. */
export async function closeRedis(): Promise<void> {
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
