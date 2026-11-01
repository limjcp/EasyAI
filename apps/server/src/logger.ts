import type { LoggerOptions } from 'pino';

/** Fields that must never appear in logs (prompts and credentials are sensitive). */
export const redactPaths = [
  'authorization',
  'apiKey',
  'prompt',
  'messages',
  'req.headers.authorization',
] as const;

export const loggerOptions: LoggerOptions = {
  level: 'info',
  redact: {
    paths: [...redactPaths],
    censor: '[REDACTED]',
  },
};
