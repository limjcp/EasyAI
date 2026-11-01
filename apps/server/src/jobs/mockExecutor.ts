import type { ExecutorPort, TokenChunk } from './types.js';

/** Deterministic fixture output: five words, as required by the Task 7 brief. */
export const MOCK_TOKENS = [
  'Hello',
  'from',
  'the',
  'mock',
  'executor',
] as const;

export interface MockExecutorOptions {
  /** Delay before each token (brief default: 1 ms). */
  delayMs?: number;
  /** Custom deterministic tokens; must contain at least five entries. */
  tokens?: readonly string[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Deterministic executor used by the non-streaming route, tests, and Task 9's
 * mock worker. It intentionally ignores the prompt so fixtures are stable and
 * prompt content never influences control-plane state.
 */
export class MockExecutor implements ExecutorPort {
  private readonly delayMs: number;
  private readonly tokens: readonly string[];

  constructor(options: MockExecutorOptions = {}) {
    this.delayMs = options.delayMs ?? 1;
    if (!Number.isFinite(this.delayMs) || this.delayMs < 0) {
      throw new TypeError('delayMs must be a finite non-negative number');
    }
    this.tokens = options.tokens ?? MOCK_TOKENS;
    if (this.tokens.length < 5) {
      throw new TypeError('MockExecutor requires at least five tokens');
    }
  }

  async *streamTokens(
    _assignmentId: string,
    _prompt: string,
  ): AsyncIterable<TokenChunk> {
    for (let index = 0; index < this.tokens.length; index += 1) {
      if (this.delayMs > 0) {
        await sleep(this.delayMs);
      }
      yield { token: this.tokens[index]!, index };
    }
  }
}
