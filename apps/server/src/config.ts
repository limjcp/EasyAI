import { z } from 'zod';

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
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
});

export type Config = z.infer<typeof configSchema>;

function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  return parsed.data;
}

export const config: Config = loadConfig(process.env);
