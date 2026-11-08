/**
 * Word-level output agreement for shadow verification (trust-verification, C1).
 *
 * Both sides are normalized, clamped to the first 4096 words, and compared with
 * a two-row LCS. Memory stays O(min(aLen, bLen)): a hostile shadow must never
 * make the control plane allocate a full matrix.
 */

export type Verdict = 'MATCH' | 'MISMATCH' | 'INCONCLUSIVE';

export interface ComparisonResult {
  verdict: Verdict;
  agreement: number;
  tokenCountRatio: number;
  reason?: string;
}

/** Only the first 4096 words of each side are compared (design §5.6). */
export const MAX_COMPARISON_WORDS = 4_096;

/** A length disagreement beyond this looks like truncation, not disagreement. */
export const MIN_TOKEN_COUNT_RATIO = 0.9;

/** Word-sequence agreement required for MATCH. */
export const MIN_AGREEMENT = 0.95;

/** Collapse whitespace, trim, split on single spaces, clamp to 4096 words. */
function words(text: string): string[] {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized === '') {
    return [];
  }
  return normalized.split(' ').slice(0, MAX_COMPARISON_WORDS);
}

/**
 * Length of the longest common subsequence of two word arrays.
 *
 * Two rolling rows over the shorter side: `previous` is the row above the
 * current DP row and `current` is reused after each swap. Never allocates
 * `aLen * bLen`.
 */
function lcsLength(a: readonly string[], b: readonly string[]): number {
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  let previous = new Uint16Array(shorter.length + 1);
  let current = new Uint16Array(shorter.length + 1);

  for (let row = 1; row <= longer.length; row += 1) {
    const word = longer[row - 1];
    for (let column = 1; column <= shorter.length; column += 1) {
      current[column] =
        word === shorter[column - 1]
          ? previous[column - 1]! + 1
          : Math.max(previous[column]!, current[column - 1]!);
    }
    const swap = previous;
    previous = current;
    current = swap;
    current.fill(0);
  }

  return previous[shorter.length]!;
}

export function compareOutputs(a: string, b: string): ComparisonResult {
  const left = words(a);
  const right = words(b);

  if (left.length === 0 || right.length === 0) {
    return {
      verdict: 'INCONCLUSIVE',
      agreement: 0,
      tokenCountRatio: 0,
      reason: 'EMPTY_OUTPUT',
    };
  }

  const longer = Math.max(left.length, right.length);
  const shorter = Math.min(left.length, right.length);
  const tokenCountRatio = shorter / longer;

  if (tokenCountRatio < MIN_TOKEN_COUNT_RATIO) {
    return {
      verdict: 'INCONCLUSIVE',
      agreement: 0,
      tokenCountRatio,
      reason: 'LENGTH_MISMATCH',
    };
  }

  const agreement = lcsLength(left, right) / longer;
  if (agreement < MIN_AGREEMENT) {
    return { verdict: 'MISMATCH', agreement, tokenCountRatio };
  }
  return { verdict: 'MATCH', agreement, tokenCountRatio };
}
