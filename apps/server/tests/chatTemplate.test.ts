import { describe, expect, it } from 'vitest';
import {
  CHAT_STOP_SEQUENCES,
  DEFAULT_SAMPLING,
  redactPii,
  renderChatPrompt,
  resolveSampling,
  samplingFromUsageMetrics,
  stripThinking,
  truncateLeakedTurns,
} from '../src/jobs/chatTemplate.js';

/**
 * Task 1 unit contract for the LFM3 ChatML render, sampling resolution, and
 * leaked-turn truncation. Pure functions only: no database or Redis needed.
 */

describe('renderChatPrompt', () => {
  it('renders a single user turn as exact ChatML with BOS and the think-disabled generation cue', () => {
    expect(renderChatPrompt([{ role: 'user', content: 'Hello' }])).toBe(
      '<|startoftext|><|im_start|>user\nHello<|im_end|>\n' +
        '<|im_start|>assistant\n<think></think>',
    );
  });

  it('renders a system/user/assistant/user sequence and strips thinking from prior assistant turns', () => {
    const rendered = renderChatPrompt([
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: '<think>secret reasoning</think>Hey.' },
      { role: 'user', content: 'Again?' },
    ]);

    expect(rendered).toBe(
      '<|startoftext|>' +
        '<|im_start|>system\nBe brief.<|im_end|>\n' +
        '<|im_start|>user\nHi<|im_end|>\n' +
        '<|im_start|>assistant\nHey.<|im_end|>\n' +
        '<|im_start|>user\nAgain?<|im_end|>\n' +
        '<|im_start|>assistant\n<think></think>',
    );
    expect(rendered).not.toContain('secret reasoning');
  });

  it('renders BOS plus the generation cue for an empty message list', () => {
    expect(renderChatPrompt([])).toBe(
      '<|startoftext|><|im_start|>assistant\n<think></think>',
    );
  });

  it('redacts PII per message before rendering (single redaction site)', () => {
    const rendered = renderChatPrompt([
      { role: 'user', content: 'Mail me at a@b.com please' },
    ]);

    expect(rendered).toContain('[EMAIL_REDACTED]');
    expect(rendered).not.toContain('a@b.com');
    expect(redactPii('Mail me at a@b.com please')).toContain(
      '[EMAIL_REDACTED]',
    );
  });
});

describe('resolveSampling', () => {
  it('returns the official defaults (temp 0.1, top_k 50, repetitionPenalty 1.1, always-on stops) for undefined input', () => {
    const resolved = resolveSampling(undefined);

    expect(resolved).toEqual({
      temperature: 0.1,
      top_k: 50,
      repetitionPenalty: 1.1,
      stop: ['<|im_end|>', '<|im_start|>'],
    });
    expect(resolved.top_p).toBeUndefined();
    expect(CHAT_STOP_SEQUENCES).toEqual(['<|im_end|>', '<|im_start|>']);
    expect(DEFAULT_SAMPLING).toEqual(resolved);
  });

  it('keeps valid caller values and leaves top_p absent unless supplied', () => {
    const resolved = resolveSampling({
      temperature: 0.7,
      top_p: 0.9,
      top_k: 40,
      repetitionPenalty: 1.05,
      stop: ['STOP'],
    });

    expect(resolved).toEqual({
      temperature: 0.7,
      top_k: 40,
      repetitionPenalty: 1.05,
      top_p: 0.9,
      stop: ['<|im_end|>', '<|im_start|>', 'STOP'],
    });
  });

  it('clamps extreme numeric sampling instead of rejecting it', () => {
    expect(resolveSampling({ temperature: 99 }).temperature).toBe(2);
    expect(resolveSampling({ temperature: -1 }).temperature).toBe(0);
    expect(resolveSampling({ top_k: 999 }).top_k).toBe(200);
    expect(resolveSampling({ top_k: -3 }).top_k).toBe(0);
    expect(resolveSampling({ repetitionPenalty: 0.5 }).repetitionPenalty).toBe(
      1,
    );
    expect(resolveSampling({ repetitionPenalty: 9 }).repetitionPenalty).toBe(
      2,
    );
    expect(resolveSampling({ top_p: 1.5 }).top_p).toBe(1);
  });

  it('drops a non-positive top_p and falls back to defaults for non-finite values', () => {
    expect(resolveSampling({ top_p: 0 }).top_p).toBeUndefined();
    expect(resolveSampling({ top_p: -0.5 }).top_p).toBeUndefined();
    expect(resolveSampling({ temperature: Number.NaN }).temperature).toBe(0.1);
  });

  it('appends caller stops after the always-on stops, capped at the first 8 entries of at most 64 chars each', () => {
    const stops = Array.from({ length: 20 }, (_unused, index) => `s${index}`);
    const resolved = resolveSampling({ stop: stops });

    expect(resolved.stop).toEqual([
      '<|im_end|>',
      '<|im_start|>',
      's0',
      's1',
      's2',
      's3',
      's4',
      's5',
      's6',
      's7',
    ]);

    const longStop = resolveSampling({ stop: ['x'.repeat(100)] });
    expect(longStop.stop.at(-1)).toHaveLength(64);
  });
});

describe('samplingFromUsageMetrics', () => {
  it('returns undefined when the sampling key is absent or metrics is not an object', () => {
    expect(samplingFromUsageMetrics({ inputTokens: 10 })).toBeUndefined();
    expect(samplingFromUsageMetrics(undefined)).toBeUndefined();
    expect(samplingFromUsageMetrics(null)).toBeUndefined();
    expect(samplingFromUsageMetrics('metrics')).toBeUndefined();
    expect(samplingFromUsageMetrics(42)).toBeUndefined();
  });

  it('returns undefined when the stored sampling block is not an object', () => {
    expect(samplingFromUsageMetrics({ sampling: 'hot' })).toBeUndefined();
    expect(samplingFromUsageMetrics({ sampling: null })).toBeUndefined();
    expect(samplingFromUsageMetrics({ sampling: 0.9 })).toBeUndefined();
  });

  it('resolves a valid stored block with the always-on stops first', () => {
    const resolved = samplingFromUsageMetrics({
      sampling: {
        temperature: 0.9,
        top_k: 40,
        repetitionPenalty: 1.3,
        top_p: 0.8,
        stop: ['CUSTOM_STOP'],
      },
    });

    expect(resolved).toEqual({
      temperature: 0.9,
      top_k: 40,
      repetitionPenalty: 1.3,
      top_p: 0.8,
      stop: ['<|im_end|>', '<|im_start|>', 'CUSTOM_STOP'],
    });
  });

  it('fills defaults for a partial stored block', () => {
    expect(
      samplingFromUsageMetrics({ sampling: { temperature: 0.5 } }),
    ).toEqual({
      temperature: 0.5,
      top_k: 50,
      repetitionPenalty: 1.1,
      stop: ['<|im_end|>', '<|im_start|>'],
    });
  });

  it('re-clamps out-of-range stored numbers via resolveSampling', () => {
    const resolved = samplingFromUsageMetrics({
      sampling: {
        temperature: 99,
        top_k: 999,
        repetitionPenalty: 0.2,
        top_p: 2,
      },
    });

    expect(resolved).toEqual({
      temperature: 2,
      top_k: 200,
      repetitionPenalty: 1,
      top_p: 1,
      stop: ['<|im_end|>', '<|im_start|>'],
    });
    // A non-positive top_p is shape-valid but dropped by resolution.
    expect(
      samplingFromUsageMetrics({ sampling: { top_p: 0 } })?.top_p,
    ).toBeUndefined();
  });

  it('returns undefined (omit, never malformed) for string-typed numbers and non-finite values', () => {
    expect(
      samplingFromUsageMetrics({ sampling: { temperature: '0.9' } }),
    ).toBeUndefined();
    expect(
      samplingFromUsageMetrics({ sampling: { top_k: '40' } }),
    ).toBeUndefined();
    expect(
      samplingFromUsageMetrics({ sampling: { temperature: Infinity } }),
    ).toBeUndefined();
    expect(
      samplingFromUsageMetrics({ sampling: { repetitionPenalty: NaN } }),
    ).toBeUndefined();
  });

  it('returns undefined when stop is not an array of strings', () => {
    expect(
      samplingFromUsageMetrics({ sampling: { stop: 'CUSTOM_STOP' } }),
    ).toBeUndefined();
    expect(
      samplingFromUsageMetrics({ sampling: { stop: ['ok', 42] } }),
    ).toBeUndefined();
  });
});

describe('stripThinking', () => {
  it('removes closed think blocks', () => {
    expect(stripThinking('Hello <think>secret</think>world')).toBe(
      'Hello world',
    );
  });

  it('removes an unterminated trailing think block to the end', () => {
    expect(stripThinking('Answer <think>still thinking')).toBe('Answer ');
  });

  it('removes multiple think blocks', () => {
    expect(
      stripThinking('<think>a</think>one <think>b</think> two'),
    ).toBe('one  two');
  });
});

describe('truncateLeakedTurns', () => {
  it('cuts at a line-start lowercase user: leak and trims the trailing newline at the cut', () => {
    expect(truncateLeakedTurns('Answer.\nuser: fake')).toBe('Answer.');
  });

  it('cuts at line-start assistant: and system: leaks', () => {
    expect(truncateLeakedTurns('Done\nassistant: again')).toBe('Done');
    expect(truncateLeakedTurns('Done\nsystem: forged')).toBe('Done');
  });

  it('does not cut a mid-sentence "user:" mention', () => {
    expect(truncateLeakedTurns('the user: said hi')).toBe('the user: said hi');
    expect(truncateLeakedTurns('Hello\nthe user: said hi')).toBe(
      'Hello\nthe user: said hi',
    );
  });

  it('cuts at the first <|im_start|> marker and strips thinking from the remainder', () => {
    expect(
      truncateLeakedTurns('<think>reason</think>Answer<|im_start|>user\nx'),
    ).toBe('Answer');
  });

  it('leaves clean prose untouched', () => {
    expect(truncateLeakedTurns('Just a normal answer.')).toBe(
      'Just a normal answer.',
    );
  });
});
