import { describe, expect, it } from 'vitest';
import { createVisibleTextFilter } from '../src/visibleTextFilter.js';
import { createVisibleTextFilter as createVisibleTextFilterFromBackend } from '../src/backend.js';

/**
 * Visible-text filter (chat-template fix, Task 2): raw streamed backend text
 * passes through here BEFORE the whitespace word-splitter, so `<think>`
 * blocks, turn markers, and stop sequences never reach the client — even
 * when a marker is split across streamed chunks.
 */

describe('createVisibleTextFilter', () => {
  it('is re-exported from backend.ts per the pinned contract', () => {
    expect(createVisibleTextFilterFromBackend).toBe(createVisibleTextFilter);
  });

  it('(a) drops a <think>...</think> block inside one push', () => {
    const filter = createVisibleTextFilter();
    const visible = filter.push('Hello <think>secret</think>world') + filter.flush();
    expect(visible).toBe('Hello world');
  });

  it('(b) holds back a <think> block split across chunk boundaries', () => {
    const filter = createVisibleTextFilter();
    expect(filter.push('<thi')).toBe('');
    expect(filter.push('nk>sec')).toBe('');
    expect(filter.push('ret</th')).toBe('');
    expect(filter.push('ink>Ans')).toBe('Ans');
    expect(filter.flush()).toBe('');
  });

  it('(c) cuts at a stop marker split across pushes and drops everything after', () => {
    const filter = createVisibleTextFilter();
    expect(filter.push('Ans<|im_st')).toBe('Ans');
    expect(filter.push('art|>user')).toBe('');
    expect(filter.flush()).toBe('');
    // Once stopped, later text is never emitted.
    expect(filter.push('more text')).toBe('');
    expect(filter.flush()).toBe('');
  });

  it('cuts at <|im_end|> in a single push', () => {
    const filter = createVisibleTextFilter();
    expect(filter.push('Done<|im_end|>trailing')).toBe('Done');
    expect(filter.flush()).toBe('');
  });

  it('(d) flush drops an incomplete marker suffix but keeps safe text', () => {
    const filter = createVisibleTextFilter();
    expect(filter.push('tail<|im')).toBe('tail');
    expect(filter.flush()).toBe('');
  });

  it('flush drops an unterminated <think> block', () => {
    const filter = createVisibleTextFilter();
    expect(filter.push('Hi <think>secret')).toBe('Hi ');
    expect(filter.flush()).toBe('');
  });

  it('flush drops a partial <think> opener at end of stream', () => {
    const filter = createVisibleTextFilter();
    expect(filter.push('abc<thin')).toBe('abc');
    expect(filter.flush()).toBe('');
  });

  it('drops multiple think blocks and an empty generation-cue block', () => {
    const filter = createVisibleTextFilter();
    const visible =
      filter.push('<think></think>Answer <think>more</think>tail') + filter.flush();
    expect(visible).toBe('Answer tail');
  });

  it('cuts at a caller-supplied stop sequence split across pushes', () => {
    const filter = createVisibleTextFilter({ stop: ['STOPNOW'] });
    expect(filter.push('abSTOP')).toBe('ab');
    expect(filter.push('NOWxyz')).toBe('');
    expect(filter.flush()).toBe('');
  });

  it('passes plain text through untouched', () => {
    const filter = createVisibleTextFilter();
    expect(filter.push('plain text')).toBe('plain text');
    expect(filter.flush()).toBe('');
  });
});
