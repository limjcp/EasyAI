import {
  createHash,
  randomBytes,
  randomInt,
  scrypt,
  timingSafeEqual,
} from 'node:crypto';
import { eq } from 'drizzle-orm';
import { config } from '../config.js';
import { db } from '../db/client.js';
import { apiKeys } from '../db/schema.js';

/** Secret shape: `oc_sk_` + 32 base62 characters (SECURITY_MODEL: shown once). */
export const API_KEY_SECRET_PREFIX = 'oc_sk_';
export const API_KEY_SECRET_LENGTH = 32;
/** `oc_sk_` + 7 characters, enough to identify a key in the dashboard. */
export const API_KEY_DISPLAY_PREFIX_LENGTH = 12;

const BASE62 =
  '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_LENGTH = 64;
const SCRYPT_MAX_MEM = 64 * 1024 * 1024;

export type ApiKeyRow = typeof apiKeys.$inferSelect;

export interface MintedApiKey {
  /** Full secret. Returned exactly once; only the hash is persisted. */
  secret: string;
  /** Display prefix persisted in `api_keys.key_prefix`. */
  prefix: string;
  /** Peppered SHA-256 of the secret; persisted in `api_keys.key_hash`. */
  keyHash: string;
}

/** Peppered SHA-256, matching the Task 2 seed's hash construction. */
export function hashApiKeySecret(secret: string): string {
  return createHash('sha256')
    .update(`${config.API_KEY_PEPPER}${secret}`)
    .digest('hex');
}

/** Cryptographically secure base62 secret, never derived from user input. */
export function generateApiKeySecret(): string {
  let secret = API_KEY_SECRET_PREFIX;
  for (let index = 0; index < API_KEY_SECRET_LENGTH; index += 1) {
    secret += BASE62[randomInt(0, BASE62.length)];
  }
  return secret;
}

/**
 * Creates an API key for `userId` and stores only its peppered hash.
 * The plaintext `secret` is returned once and never written to the database.
 */
export async function mintApiKey(
  userId: string,
  scopes: string[],
): Promise<MintedApiKey> {
  const secret = generateApiKeySecret();
  const prefix = secret.slice(0, API_KEY_DISPLAY_PREFIX_LENGTH);
  const keyHash = hashApiKeySecret(secret);

  await db.insert(apiKeys).values({
    userId,
    keyPrefix: prefix,
    keyHash,
    scopes: [...scopes],
  });

  return { secret, prefix, keyHash };
}

/**
 * Resolves an API key secret to its row, or `null` when the key does not exist,
 * has been revoked, or is past its expiry. This is only the credential check;
 * `last_used_at` is refreshed by `touchApiKeyLastUsed` after the owning user
 * also passes the active-status check.
 */
export async function verifyApiKey(secret: string): Promise<ApiKeyRow | null> {
  if (
    typeof secret !== 'string' ||
    !secret.startsWith(API_KEY_SECRET_PREFIX)
  ) {
    return null;
  }

  const [row] = await db
    .select()
    .from(apiKeys)
    .where(eq(apiKeys.keyHash, hashApiKeySecret(secret)))
    .limit(1);

  if (!row) {
    return null;
  }
  if (row.revokedAt !== null) {
    return null;
  }
  if (row.expiresAt !== null && row.expiresAt.getTime() <= Date.now()) {
    return null;
  }

  return row;
}

/**
 * Marks a verified key as used. Callers invoke this only after the key's owner
 * is confirmed active, so rejected (revoked/expired/suspended) auth attempts
 * never refresh `last_used_at`.
 */
export async function touchApiKeyLastUsed(id: string): Promise<Date> {
  const lastUsedAt = new Date();
  await db
    .update(apiKeys)
    .set({ lastUsedAt })
    .where(eq(apiKeys.id, id));
  return lastUsedAt;
}

function scryptAsync(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      salt,
      SCRYPT_KEY_LENGTH,
      { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAX_MEM },
      (error, derivedKey) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(derivedKey);
      },
    );
  });
}

/**
 * Hashes a user password with scrypt and a per-password random salt.
 * Format: `scrypt$N$r$p$<salt-hex>$<hash-hex>`.
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derivedKey = await scryptAsync(password, salt);
  return [
    'scrypt',
    SCRYPT_N,
    SCRYPT_R,
    SCRYPT_P,
    salt.toString('hex'),
    derivedKey.toString('hex'),
  ].join('$');
}

/**
 * Constant-time verification of a stored `hashPassword` value. Malformed or
 * unknown-format hashes fail closed (return `false`) instead of throwing.
 */
export async function verifyPassword(
  password: string,
  storedHash: string,
): Promise<boolean> {
  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    return false;
  }

  const [, nRaw, rRaw, pRaw, saltHex, hashHex] = parts;
  const n = Number(nRaw);
  const r = Number(rRaw);
  const p = Number(pRaw);
  if (
    !Number.isInteger(n) ||
    !Number.isInteger(r) ||
    !Number.isInteger(p) ||
    n < 2 ||
    n > 1_048_576 ||
    r < 1 ||
    r > 32 ||
    p < 1 ||
    p > 16 ||
    !/^[0-9a-f]+$/i.test(saltHex ?? '') ||
    !/^[0-9a-f]+$/i.test(hashHex ?? '')
  ) {
    return false;
  }

  const expected = Buffer.from(hashHex, 'hex');
  const salt = Buffer.from(saltHex, 'hex');

  try {
    const actual = await new Promise<Buffer>((resolve, reject) => {
      scrypt(
        password,
        salt,
        expected.length,
        { N: n, r, p, maxmem: SCRYPT_MAX_MEM },
        (error, derivedKey) => {
          if (error) {
            reject(error);
            return;
          }
          resolve(derivedKey);
        },
      );
    });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}
