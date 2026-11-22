import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type {
  StatusView,
  WorkerChatMessage,
  WorkerChatResult,
} from '../src/api';
import type { StatusSnapshot } from '../src/controller';
import {
  applyChatFailure,
  applyChatSuccess,
  beginChatSend,
  buildChatView,
  capOutgoingChars,
  chatErrorMessage,
  chatWorkerRunning,
  CHAT_DAILY_LIMIT,
  CHAT_EMPTY_REPLY_TEXT,
  CHAT_CONTEXT_TEXT,
  CHAT_MAX_OUTGOING_CHARS,
  CHAT_MAX_OUTGOING_MESSAGES,
  createChatState,
  formatChatLimit,
  formatRemaining,
  planChatRender,
  resetChat,
  type ChatState,
} from '../src/screens/chat';

/**
 * The Chat screen is deliberately a pure view model and a set of transition
 * helpers over in-memory state plus the worker snapshot. These tests pin the
 * copy, allowance, disabled states, request/response transitions, append-only
 * transcript plan, and the central safety rule: no assistant message exists
 * until the worker returns real output. No Tauri bridge or DOM is needed.
 */

function chatState(overrides: Partial<ChatState> = {}): ChatState {
  return { ...createChatState(), ...overrides };
}

function chatResult(overrides: Partial<WorkerChatResult> = {}): WorkerChatResult {
  return { output: 'A real reply.', remaining: 9, limit: 10, ...overrides };
}

function sendStart(state: ChatState, draft: string) {
  const start = beginChatSend(state, draft);
  if (start === null) {
    throw new Error('expected the send to start');
  }
  return start;
}

function successState(
  state: ChatState,
  result: WorkerChatResult,
): ChatState {
  const next = applyChatSuccess(state, result);
  if (next === null) {
    throw new Error('expected a successful reply state');
  }
  return next;
}

function status(state: string): StatusView {
  return {
    state,
    jobsCompleted: 0,
    tokensProduced: 0,
    uptimeMs: 0,
    restarts: 0,
  };
}

function snapshot(state: string | null): Pick<StatusSnapshot, 'status'> {
  return { status: state === null ? null : status(state) };
}

const user = (content: string): WorkerChatMessage => ({
  role: 'user',
  content,
});
const assistant = (content: string): WorkerChatMessage => ({
  role: 'assistant',
  content,
});

describe('chatWorkerRunning', () => {
  it('treats no snapshot and DOWN/PAUSED/ERROR as stopped', () => {
    expect(chatWorkerRunning(snapshot(null))).toBe(false);
    for (const state of ['DOWN', 'PAUSED', 'ERROR']) {
      expect(chatWorkerRunning(snapshot(state))).toBe(false);
    }
  });

  it('treats live IDLE and EXECUTING states as running', () => {
    expect(chatWorkerRunning(snapshot('IDLE'))).toBe(true);
    expect(chatWorkerRunning(snapshot('EXECUTING'))).toBe(true);
  });
});

describe('chatErrorMessage', () => {
  it.each([
    ['WORKER_CHAT_LIMIT_REACHED', 'Daily free chat limit reached. It resets at 00:00 UTC.'],
    ['NO_CAPACITY', 'No worker is available to answer right now. Try again in a moment.'],
    ['WORKER_NOT_ONLINE', 'No worker is available to answer right now. Try again in a moment.'],
    ['WORKER_CHAT_UNAVAILABLE', 'No worker is available to answer right now. Try again in a moment.'],
    ['NO_SESSION', 'Chat is unavailable right now. Try again in a moment.'],
    ['CHAT_FAILED', 'Chat is unavailable right now. Try again in a moment.'],
    ['STAGE_TIMEOUT', 'Chat is unavailable right now. Try again in a moment.'],
    ['EMPTY_RESPONSE', 'The worker returned no text. Your free message was not used.'],
    ['CONTEXT_LIMIT', 'That conversation is too long. Start a new chat.'],
    ['VALIDATION_FAILED', 'That conversation is too long. Start a new chat.'],
    ['SOMETHING_NEW', 'Chat is unavailable right now. Try again in a moment.'],
  ])('maps %s to honest user copy', (code, expected) => {
    expect(chatErrorMessage({ code, message: 'raw control-plane detail' })).toBe(expected);
  });

  it('uses the exported empty-reply and context copy constants', () => {
    expect(chatErrorMessage({ code: 'EMPTY_RESPONSE' })).toBe(
      CHAT_EMPTY_REPLY_TEXT,
    );
    expect(chatErrorMessage({ code: 'CONTEXT_LIMIT' })).toBe(CHAT_CONTEXT_TEXT);
    expect(chatErrorMessage({ code: 'VALIDATION_FAILED' })).toBe(
      CHAT_CONTEXT_TEXT,
    );
  });

  it('falls back to the generic sentence for non-object failures', () => {
    expect(chatErrorMessage('socket closed')).toBe(
      'Chat is unavailable right now. Try again in a moment.',
    );
    expect(chatErrorMessage(undefined)).toBe(
      'Chat is unavailable right now. Try again in a moment.',
    );
  });
});

describe('allowance formatting', () => {
  it('reads as a full sentence with the daily allowance', () => {
    expect(formatRemaining(9, 10)).toBe('9 of 10 free chats left today');
    expect(formatRemaining(10, 10)).toBe('10 of 10 free chats left today');
    expect(formatRemaining(0, 10)).toBe('0 of 10 free chats left today');
  });

  it('does not render broken numbers', () => {
    expect(formatRemaining(Number.NaN, 10)).toBe('0 of 10 free chats left today');
    expect(formatRemaining(3, Number.NaN)).toBe('3 of 10 free chats left today');
  });

  it('formats the allowance chip from the same limit', () => {
    expect(formatChatLimit(CHAT_DAILY_LIMIT)).toBe('10 free chats/day');
    expect(formatChatLimit(12)).toBe('12 free chats/day');
    expect(formatChatLimit(0)).toBe('10 free chats/day');
  });
});

describe('beginChatSend', () => {
  it('appends exactly one user message and no assistant message', () => {
    const start = sendStart(
      chatState({ messages: [assistant('Earlier answer')] }),
      'Hello network',
    );

    expect(start.state.messages).toEqual([
      assistant('Earlier answer'),
      user('Hello network'),
    ]);
    expect(start.state.messages.filter((message) => message.role === 'user')).toHaveLength(1);
    expect(start.state.messages.at(-1)).toEqual(user('Hello network'));
    expect(start.state.sending).toBe(true);
    expect(start.state.draft).toBe('Hello network');
    expect(start.state.error).toBeNull();
    expect(start.outgoing).toEqual(start.state.messages);
    expect(start.outgoing.some((message) => message.content === 'Hello network' && message.role === 'assistant')).toBe(false);
  });

  it('starts only once and only with a non-empty draft', () => {
    expect(beginChatSend(chatState(), '')).toBeNull();
    expect(beginChatSend(chatState(), '   ')).toBeNull();
    expect(
      beginChatSend(chatState({ sending: true, draft: 'Hello' }), 'Hello'),
    ).toBeNull();
  });

  it('caps only the outgoing payload at the core message limit and keeps the transcript', () => {
    const history = Array.from({ length: 40 }, (_, index) =>
      index % 2 === 0
        ? user(`Question ${String(index)}`)
        : assistant(`Answer ${String(index)}`),
    );

    const start = sendStart(chatState({ messages: history }), 'New question');

    expect(start.outgoing).toHaveLength(CHAT_MAX_OUTGOING_MESSAGES);
    expect(start.outgoing.at(-1)).toEqual(user('New question'));
    expect(start.state.messages).toHaveLength(history.length + 1);
  });

  it('drops the oldest messages when the outgoing character budget is exceeded', () => {
    const history = Array.from({ length: 20 }, (_, index) =>
      index % 2 === 0
        ? user(`Question ${String(index)} ${'u'.repeat(400)}`)
        : assistant(`Answer ${String(index)} ${'a'.repeat(400)}`),
    );
    const draft = 'The newest question';

    const start = sendStart(chatState({ messages: history }), draft);

    // The 30-message cap does not apply here, the 6k character budget does.
    expect(history.length + 1).toBeLessThanOrEqual(CHAT_MAX_OUTGOING_MESSAGES);
    expect(start.outgoing.length).toBeLessThan(history.length + 1);
    expect(start.outgoing.at(-1)).toEqual(user(draft));
    expect(
      start.outgoing.reduce((sum, message) => sum + message.content.length, 0),
    ).toBeLessThanOrEqual(CHAT_MAX_OUTGOING_CHARS);

    // Oldest-first trimming keeps a suffix of the transcript, never a middle
    // slice, and the visible transcript stays complete.
    expect(start.outgoing).toEqual(
      start.state.messages.slice(
        start.state.messages.length - start.outgoing.length,
      ),
    );
    expect(start.state.messages).toHaveLength(history.length + 1);
  });

  it('keeps the newest message even when it alone exceeds the budget', () => {
    const draft = 'x'.repeat(CHAT_MAX_OUTGOING_CHARS + 500);
    const start = sendStart(
      chatState({ messages: [assistant('Old reply'), user('Old question')] }),
      draft,
    );

    expect(start.outgoing).toEqual([user(draft)]);
    expect(start.state.messages).toHaveLength(3);
  });

  it('still applies the 30-message cap before the character budget', () => {
    const history = Array.from({ length: 40 }, (_, index) =>
      index % 2 === 0
        ? user(`Question ${String(index)}`)
        : assistant(`Answer ${String(index)}`),
    );

    const start = sendStart(chatState({ messages: history }), 'New question');

    expect(capOutgoingChars(start.outgoing)).toEqual(start.outgoing);
    expect(start.outgoing).toHaveLength(CHAT_MAX_OUTGOING_MESSAGES);
  });
});

describe('resetChat', () => {
  it('clears the transcript, draft, sending flag, and error but keeps the allowance', () => {
    const state = chatState({
      messages: [user('Hello'), assistant('Hi')],
      draft: 'Unsent draft',
      sending: true,
      remaining: 7,
      limit: 10,
      error: 'Chat is unavailable right now. Try again in a moment.',
    });

    const reset = resetChat(state);

    expect(reset.messages).toEqual([]);
    expect(reset.draft).toBe('');
    expect(reset.sending).toBe(false);
    expect(reset.error).toBeNull();
    expect(reset.remaining).toBe(7);
    expect(reset.limit).toBe(10);
    expect(buildChatView(reset, true)).toMatchObject({
      empty: true,
      inputDisabled: false,
      sendDisabled: true,
      newChatDisabled: false,
      remainingText: '7 of 10 free chats left today',
      limitText: '10 free chats/day',
    });
  });

  it('does not change the allowance on a fresh state', () => {
    const reset = resetChat(createChatState());

    expect(reset.remaining).toBe(CHAT_DAILY_LIMIT);
    expect(reset.limit).toBe(CHAT_DAILY_LIMIT);
  });
});

describe('applyChatSuccess', () => {
  it('appends exactly one assistant message and updates the allowance', () => {
    const start = sendStart(chatState(), 'Hello network');
    const next = successState(
      start.state,
      chatResult({ output: '  Hello contributor.  ', remaining: 9, limit: 10 }),
    );

    expect(next.messages).toEqual([
      user('Hello network'),
      assistant('Hello contributor.'),
    ]);
    expect(next.messages.filter((message) => message.role === 'assistant')).toHaveLength(1);
    expect(next.sending).toBe(false);
    expect(next.draft).toBe('');
    expect(next.error).toBeNull();
    expect(next.remaining).toBe(9);
    expect(next.limit).toBe(10);
    expect(formatRemaining(next.remaining, next.limit)).toBe(
      '9 of 10 free chats left today',
    );
    expect(buildChatView(next, true).limitText).toBe('10 free chats/day');
  });

  it('updates the chip from a changed result limit', () => {
    const start = sendStart(chatState(), 'Hello');
    const next = successState(
      start.state,
      chatResult({ remaining: 11, limit: 12 }),
    );

    expect(next.limit).toBe(12);
    expect(buildChatView(next, true).limitText).toBe('12 free chats/day');
  });

  it('returns null for an empty or whitespace reply and adds no assistant', () => {
    const start = sendStart(chatState(), 'Hello');

    expect(applyChatSuccess(start.state, chatResult({ output: '   ' }))).toBeNull();
    expect(start.state.messages.some((message) => message.role === 'assistant')).toBe(false);
  });
});

describe('applyChatFailure', () => {
  it('removes the pending user bubble, keeps the draft, and resets the count on a daily limit', () => {
    const start = sendStart(
      chatState({ messages: [assistant('Earlier')], remaining: 9 }),
      'One more question',
    );
    const failed = applyChatFailure(start.state, {
      code: 'WORKER_CHAT_LIMIT_REACHED',
      message: 'raw detail',
    });

    expect(failed.sending).toBe(false);
    expect(failed.draft).toBe('One more question');
    expect(failed.messages).toEqual([assistant('Earlier')]);
    expect(failed.messages.at(-1)).toEqual(assistant('Earlier'));
    expect(failed.error).toBe(
      'Daily free chat limit reached. It resets at 00:00 UTC.',
    );
    expect(failed.remaining).toBe(0);
    expect(formatRemaining(failed.remaining, failed.limit)).toBe(
      '0 of 10 free chats left today',
    );
  });

  it('removes the pending bubble and keeps the last known allowance on other failures', () => {
    const start = sendStart(chatState({ remaining: 9 }), 'Hello');
    const failed = applyChatFailure(start.state, { code: 'NO_CAPACITY' });

    expect(failed.sending).toBe(false);
    expect(failed.draft).toBe('Hello');
    expect(failed.messages).toEqual([]);
    expect(failed.remaining).toBe(9);
    expect(failed.error).toBe(
      'No worker is available to answer right now. Try again in a moment.',
    );
  });

  it('does not duplicate the user message when the draft is retried', () => {
    const start = sendStart(chatState(), 'Hello');
    const failed = applyChatFailure(start.state, { code: 'CHAT_FAILED' });

    expect(failed.messages).toEqual([]);
    expect(failed.draft).toBe('Hello');

    const retry = sendStart(failed, failed.draft);
    expect(retry.outgoing).toEqual([user('Hello')]);
    expect(retry.state.messages).toEqual([user('Hello')]);
    expect(retry.state.messages.filter((message) => message.role === 'user')).toHaveLength(1);
  });
});

describe('send-to-success sequence', () => {
  it('adds one user message, no assistant, then exactly one assistant on success', () => {
    const start = sendStart(chatState(), 'Hello');
    expect(start.state.messages).toEqual([user('Hello')]);
    expect(start.state.messages.some((message) => message.role === 'assistant')).toBe(false);

    const next = successState(start.state, chatResult());
    expect(next.messages).toEqual([user('Hello'), assistant('A real reply.')]);
    expect(next.messages.filter((message) => message.role === 'assistant')).toHaveLength(1);
  });

  it('never produces an assistant message from a failed or empty reply', () => {
    const start = sendStart(chatState(), 'Hello');

    expect(applyChatSuccess(start.state, chatResult({ output: '' }))).toBeNull();

    const failed = applyChatFailure(start.state, { code: 'CHAT_FAILED' });
    expect(failed.messages.some((message) => message.role === 'assistant')).toBe(false);
  });
});

describe('planChatRender', () => {
  it('appends only the new bubbles and never recreates the rendered prefix', () => {
    const first = user('One');
    const reply = assistant('Two');
    const third = user('Three');

    expect(planChatRender([], [first])).toEqual({
      reset: false,
      appended: [first],
    });
    expect(planChatRender([first], [first, reply])).toEqual({
      reset: false,
      appended: [reply],
    });
    expect(planChatRender([first, reply], [first, reply, third])).toEqual({
      reset: false,
      appended: [third],
    });
    expect(planChatRender([first, reply], [first, reply])).toEqual({
      reset: false,
      appended: [],
    });
  });

  it('rebuilds only when the previous transcript is not a prefix', () => {
    const first = user('One');
    const reply = assistant('Two');

    expect(planChatRender([], [])).toEqual({ reset: false, appended: [] });
    expect(planChatRender([first, reply], [first])).toEqual({
      reset: true,
      appended: [first],
    });
    expect(planChatRender([first], [reply])).toEqual({
      reset: true,
      appended: [reply],
    });
  });
});

describe('buildChatView', () => {
  it('starts empty with the full allowance and a disabled empty composer', () => {
    const view = buildChatView(chatState(), true);

    expect(view.empty).toBe(true);
    expect(view.stopped).toBe(false);
    expect(view.sending).toBe(false);
    expect(view.statusText).toBe('');
    expect(view.error).toBeNull();
    expect(view.remainingText).toBe('10 of 10 free chats left today');
    expect(view.limitText).toBe('10 free chats/day');
    expect(view.inputDisabled).toBe(false);
    expect(view.sendDisabled).toBe(true);
    expect(view.newChatDisabled).toBe(false);
    expect(view.messages).toEqual([]);
  });

  it('enables send once the draft has text', () => {
    const view = buildChatView(chatState({ draft: 'Hello network' }), true);

    expect(view.inputDisabled).toBe(false);
    expect(view.sendDisabled).toBe(false);
  });

  it('disables the composer and shows the stopped copy when the worker is not running', () => {
    const stopped = buildChatView(chatState({ draft: 'Hello' }), false);

    expect(stopped.stopped).toBe(true);
    expect(stopped.inputDisabled).toBe(true);
    expect(stopped.sendDisabled).toBe(true);
    expect(stopped.remainingText).toBe('10 of 10 free chats left today');
  });

  it('shows sending status while keeping the draft and no assistant reply', () => {
    const sent = user('Hello network');
    const view = buildChatView(
      chatState({ messages: [sent], draft: 'Hello network', sending: true }),
      true,
    );

    expect(view.sending).toBe(true);
    expect(view.statusText).toBe('Sending…');
    expect(view.inputDisabled).toBe(true);
    expect(view.sendDisabled).toBe(true);
    expect(view.newChatDisabled).toBe(true);
    expect(view.messages).toEqual([sent]);
    expect(view.messages.some((message) => message.role === 'assistant')).toBe(false);
  });

  it('shows the assistant reply and the remaining allowance after success', () => {
    const view = buildChatView(
      chatState({
        messages: [user('Hello network'), assistant('Hello contributor.')],
        remaining: 9,
      }),
      true,
    );

    expect(view.empty).toBe(false);
    expect(view.sending).toBe(false);
    expect(view.statusText).toBe('');
    expect(view.remainingText).toBe('9 of 10 free chats left today');
    expect(view.messages.at(-1)).toEqual(assistant('Hello contributor.'));
    expect(view.inputDisabled).toBe(false);
    expect(view.sendDisabled).toBe(true);
  });

  it('shows the daily-limit copy without inventing an assistant reply', () => {
    const view = buildChatView(
      chatState({
        messages: [user('One more question')],
        draft: 'One more question',
        remaining: 0,
        error: 'Daily free chat limit reached. It resets at 00:00 UTC.',
      }),
      true,
    );

    expect(view.error).toBe(
      'Daily free chat limit reached. It resets at 00:00 UTC.',
    );
    expect(view.statusText).toBe('');
    expect(view.messages.some((message) => message.role === 'assistant')).toBe(false);
    expect(view.sendDisabled).toBe(false);
  });

  it('shows the generic error copy without inventing an assistant reply', () => {
    const view = buildChatView(
      chatState({
        messages: [user('Hello')],
        draft: 'Hello',
        error: 'Chat is unavailable right now. Try again in a moment.',
      }),
      true,
    );

    expect(view.error).toBe(
      'Chat is unavailable right now. Try again in a moment.',
    );
    expect(view.messages.some((message) => message.role === 'assistant')).toBe(false);
  });
});

describe('Chat tab markup', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const panelStart = html.indexOf('id="panel-chat"');
  const panelEnd = html.indexOf('</section>', panelStart);
  const panel = html.slice(panelStart, panelEnd);

  function elementMarkup(id: string): string {
    const idIndex = html.indexOf(`id="${id}"`);
    if (idIndex < 0) {
      return '';
    }
    const start = html.lastIndexOf('<', idIndex);
    const close = html.indexOf('>', idIndex);
    return html.slice(start, close + 1);
  }

  function elementText(id: string): string {
    const idIndex = html.indexOf(`id="${id}"`);
    if (idIndex < 0) {
      return '';
    }
    const open = html.indexOf('>', idIndex);
    const close = html.indexOf('</', open);
    return html
      .slice(open + 1, close)
      .replace(/\s+/g, ' ')
      .trim();
  }

  it('places Chat after Status, with Setup first and Diagnostics last', () => {
    const tabIds = [
      'tab-setup',
      'tab-enroll',
      'tab-limits',
      'tab-status',
      'tab-chat',
      'tab-credits',
      'tab-diagnostics',
    ];
    const indexes = tabIds.map((id) => html.indexOf(`id="${id}"`));

    expect(indexes.every((index) => index >= 0)).toBe(true);
    expect(indexes).toEqual([...indexes].sort((left, right) => left - right));
  });

  it('wires the Chat tab to the hidden panel with the expected tab attributes', () => {
    const tab = html.match(/<button\s+id="tab-chat"[\s\S]*?>/)?.[0] ?? '';

    expect(tab).toContain('role="tab"');
    expect(tab).toContain('aria-controls="panel-chat"');
    expect(tab).toContain('tabindex="-1"');
    expect(panel).toContain('role="tabpanel"');
    expect(panel).toContain('aria-labelledby="tab-chat"');
    expect(panel).toContain('hidden');
  });

  it('declares a polite transcript log and live allowance/stopped copy', () => {
    expect(panel).toContain('role="log"');
    expect(panel).toContain('aria-live="polite"');
    expect(panel).toContain('aria-label="Chat transcript"');
    expect(panel).toContain('Uses no credits. Messages are not saved in the app.');

    for (const id of ['chat-remaining', 'chat-stopped']) {
      const markup = elementMarkup(id);
      expect(markup).toContain('role="status"');
      expect(markup).toContain('aria-live="polite"');
    }
  });

  it('starts with the full allowance and the matching chip', () => {
    expect(elementText('chat-remaining')).toBe(
      formatRemaining(CHAT_DAILY_LIMIT, CHAT_DAILY_LIMIT),
    );
    expect(elementText('chat-remaining')).toBe('10 of 10 free chats left today');
    expect(elementText('chat-limit-chip')).toBe(
      formatChatLimit(CHAT_DAILY_LIMIT),
    );
    expect(elementText('chat-limit-chip')).toBe('10 free chats/day');
  });

  it('offers a compact New chat control that is inert while sending', () => {
    const markup = elementMarkup('chat-new');

    expect(markup).toContain('id="chat-new"');
    expect(markup).toContain('type="button"');
    expect(markup).toContain('class="chat-new"');
    expect(elementText('chat-new')).toBe('New chat');
    expect(panel).toContain('chat-header');
    expect(elementText('chat-limit-chip')).toBe('10 free chats/day');
    expect(buildChatView(chatState(), true).newChatDisabled).toBe(false);
    expect(
      buildChatView(chatState({ sending: true }), true).newChatDisabled,
    ).toBe(true);
  });

  it('offers no spend, transfer, withdraw, buy, or token controls', () => {
    const creditsStart = html.indexOf('id="panel-credits"');
    const chatPanel = html.slice(panelStart, creditsStart);

    expect(chatPanel).not.toContain('$KONX');
    expect(chatPanel).not.toMatch(
      /\b(buy|sell|spend|transfer|withdraw|payout|token)\b/i,
    );
  });
});
