import type { LoggerOptions } from 'pino';

/** Fields that must never appear in logs (prompts and credentials are sensitive). */
export const redactPaths = [
  'authorization',
  'apiKey',
  'prompt',
  'messages',
  'req.headers.authorization',
  'req.remoteAddress',
  'err.prompt',
  'err.messages',
  'req.body.prompt',
  'req.body.messages',
  '*.token',
  '*.chunk',
] as const;

export const loggerOptions: LoggerOptions = {
  level: 'info',
  redact: {
    paths: [...redactPaths],
    censor: '[REDACTED]',
  },
};

/**
 * Log-safe projection of an unknown thrown value. Raw error objects can carry
 * request payload (and therefore prompt/token text) on custom properties, so
 * log sites pass only these fields.
 */
export interface ErrorSummary {
  name: string;
  message: string;
  stack?: string;
}

export function errorSummary(error: unknown): ErrorSummary {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      ...(error.stack === undefined ? {} : { stack: error.stack }),
    };
  }
  return { name: 'Error', message: String(error) };
}
