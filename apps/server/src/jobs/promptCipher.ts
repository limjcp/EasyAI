/**
 * Prompt-at-rest encryption (trust-verification slice, C1 Task 7).
 *
 * Prompts are execution payload: they live only in ephemeral Redis holds and
 * must be unreadable at rest. Values are sealed with AES-256-GCM under a
 * 32-byte key from `PROMPT_ENCRYPTION_KEY`, and the job id is bound as
 * additional authenticated data so a ciphertext copied to another job's key
 * fails authentication.
 *
 * Wire format: `v1:<iv base64>:<tag base64>:<ciphertext base64>`.
 *
 * The key is read from the environment at call time (not cached at module
 * import) so a process that starts with a key and tests that inject one later
 * observe the same value the startup config validation saw.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/** Environment variable carrying the base64-encoded 32-byte AES key. */
export const PROMPT_ENCRYPTION_KEY_ENV = 'PROMPT_ENCRYPTION_KEY';

const VALUE_PREFIX = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

/**
 * Decodes `raw` as a canonical base64 32-byte key. Throws (naming the
 * variable) for anything else: startup validation and every encryption call
 * share this check so a bad key can never silently weaken the cipher.
 */
export function decodePromptEncryptionKey(raw: string): Buffer {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(
      `${PROMPT_ENCRYPTION_KEY_ENV} is empty; expected a base64-encoded 32-byte key`,
    );
  }
  const key = Buffer.from(trimmed, 'base64');
  // Buffer.from(..., 'base64') ignores invalid characters, so compare the
  // canonical encoding as well as the decoded length.
  const canonical = key.toString('base64').replace(/=+$/u, '');
  if (
    key.length !== KEY_BYTES ||
    canonical !== trimmed.replace(/=+$/u, '')
  ) {
    throw new Error(
      `${PROMPT_ENCRYPTION_KEY_ENV} must be a base64-encoded 32-byte key`,
    );
  }
  return key;
}

/** True only when a valid key is configured; throws when one is malformed. */
export function promptCipherReady(): boolean {
  return configuredKey() !== null;
}

function configuredKey(): Buffer | null {
  const raw = process.env[PROMPT_ENCRYPTION_KEY_ENV];
  if (raw === undefined) {
    return null;
  }
  return decodePromptEncryptionKey(raw);
}

function requireKey(): Buffer {
  const key = configuredKey();
  if (key === null) {
    throw new Error(`${PROMPT_ENCRYPTION_KEY_ENV} is not configured`);
  }
  return key;
}

/**
 * Encrypts `plain` bound to `jobId`. A fresh random IV is generated per call,
 * so identical prompts never produce identical ciphertexts.
 */
export function encryptPrompt(plain: string, jobId: string): string {
  const key = requireKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(jobId, 'utf8'));
  const ciphertext = Buffer.concat([
    cipher.update(plain, 'utf8'),
    cipher.final(),
  ]);
  return [
    VALUE_PREFIX,
    iv.toString('base64'),
    cipher.getAuthTag().toString('base64'),
    ciphertext.toString('base64'),
  ].join(':');
}

/**
 * Decrypts a value produced by `encryptPrompt` for the same `jobId`.
 * Malformed input and authentication failures (wrong job id, tampered bytes)
 * both throw.
 */
export function decryptPrompt(value: string, jobId: string): string {
  const key = requireKey();
  const segments = value.split(':');
  if (segments.length !== 4 || segments[0] !== VALUE_PREFIX) {
    throw new Error('malformed encrypted prompt value');
  }
  const iv = Buffer.from(segments[1]!, 'base64');
  const tag = Buffer.from(segments[2]!, 'base64');
  const ciphertext = Buffer.from(segments[3]!, 'base64');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new Error('malformed encrypted prompt value');
  }

  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(jobId, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString('utf8');
  } catch (error) {
    throw new Error('prompt decryption failed', { cause: error });
  }
}
