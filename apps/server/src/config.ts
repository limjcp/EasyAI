import { z } from 'zod';
import {
  PROMPT_ENCRYPTION_KEY_ENV,
  decodePromptEncryptionKey,
} from './jobs/promptCipher.js';

/**
 * Development defaults keep the scaffold runnable out of the box.
 * Deployments must override every secret and connection string.
 */
const configSchema = z.object({
  DATABASE_URL: z
    .string()
    .url()
    .default('postgres://postgres:postgres@localhost:5432/easyai'),
  REDIS_URL: z.string().url().default('redis://localhost:6379'),
  API_KEY_PEPPER: z.string().min(1).default('dev-only-change-me'),
  WORKER_JWT_SECRET: z.string().min(1).default('dev-only-change-me'),
  TRUSTED_MANIFEST_PUBKEY: z.string().min(1).default('dev-only-change-me'),
  /** Operator credential for `/v1/admin/workers/*`; absent disables release. */
  ADMIN_TOKEN: z.string().min(1).optional(),
  /**
   * Base64-encoded 32-byte AES-256-GCM key for prompt holds. Required in
   * production so prompts are never stored in plaintext at rest.
   */
  PROMPT_ENCRYPTION_KEY: z.string().optional(),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
});

export type Config = z.infer<typeof configSchema>;

/**
 * Validates the prompt-encryption key alongside the rest of the schema.
 *
 * - absent: allowed outside production (one startup warning), fatal in
 *   production because prompt holds would otherwise be plaintext;
 * - present but malformed: fatal in every environment, so a bad key never
 *   silently falls back to plaintext.
 *
 * Exported because the built server invokes it when the chat gateway is
 * registered: importing `config` stays side-effect-light for tools and tests,
 * while an actual server boot always runs this check.
 */
export function assertPromptCipherConfigured(env: NodeJS.ProcessEnv): void {
  const raw = env[PROMPT_ENCRYPTION_KEY_ENV];
  if (raw === undefined) {
    if (env.NODE_ENV === 'production') {
      throw new Error(
        `${PROMPT_ENCRYPTION_KEY_ENV} is required in production: ` +
          'prompt holds must be encrypted at rest',
      );
    }
    return;
  }
  // Throws a message naming the variable for empty or non-32-byte keys.
  decodePromptEncryptionKey(raw);
}

function parseConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  return parsed.data;
}

/**
 * Builds the process config with every startup check. Exported for
 * programmatic config construction; `buildApp` runs the same prompt-key check
 * through `assertPromptCipherConfigured`.
 */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = parseConfig(env);
  assertPromptCipherConfigured(env);
  return parsed;
}

export const config: Config = parseConfig(process.env);

if (
  config.PROMPT_ENCRYPTION_KEY === undefined &&
  process.env.NODE_ENV !== 'production'
) {
  // Exactly one startup warning in every non-production environment. Tests
  // that never touch prompts stay runnable without provisioning a key.
  console.warn(
    `[config] ${PROMPT_ENCRYPTION_KEY_ENV} is not set; ` +
      'prompt holds are stored unencrypted (development only)',
  );
}
