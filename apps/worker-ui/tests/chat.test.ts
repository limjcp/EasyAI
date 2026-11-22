import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { StatusView, WorkerChatMessage } from '../src/api';
import type { StatusSnapshot } from '../src/controller';
import {
  applyChatFailure,
  buildChatView,
  chatErrorMessage,
  chatWorkerRunning,
  createChatState,
  formatRemaining,
  type ChatState,
} from '../src/screens/chat';

/**
 * The Chat screen is deliberately a pure view model over in-memory state plus
 * the worker snapshot. These tests pin the copy, allowance, disabled states,
 * and the central safety rule: no assistant message exists until the worker
 * returns real output. No Tauri bridge or DOM is needed.
 */

function chatState(overrides: Partial<ChatState> = {}): ChatState {
  return { ...createChatState(), ...overrides };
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
    ['SOMETHING_NEW', 'Chat is unavailable right now. Try again in a moment.'],
  ])('maps %s to honest user copy', (code, expected) => {
    expect(chatErrorMessage({ code, message: 'raw control-plane detail' })).toBe(expected);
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

describe('formatRemaining', () => {
  it('reads as a full sentence with the daily allowance', () => {
    expect(formatRemaining(9, 10)).toBe('9 of 10 free chats left today');
    expect(formatRemaining(10, 10)).toBe('10 of 10 free chats left today');
    expect(formatRemaining(0, 10)).toBe('0 of 10 free chats left today');
  });

  it('does not render broken numbers', () => {
    expect(formatRemaining(Number.NaN, 10)).toBe('0 of 10 free chats left today');
    expect(formatRemaining(3, Number.NaN)).toBe('3 of 10 free chats left today');
  });
});

describe('applyChatFailure', () => {
  it('stops sending, keeps the transcript, and resets the count on a daily limit', () => {
    const failed = applyChatFailure(
      chatState({
        messages: [user('One more question')],
        draft: 'One more question',
        sending: true,
        remaining: 9,
      }),
      { code: 'WORKER_CHAT_LIMIT_REACHED', message: 'raw detail' },
    );

    expect(failed.sending).toBe(false);
    expect(failed.draft).toBe('One more question');
    expect(failed.messages).toEqual([user('One more question')]);
    expect(failed.error).toBe(
      'Daily free chat limit reached. It resets at 00:00 UTC.',
    );
    expect(failed.remaining).toBe(0);
    expect(formatRemaining(failed.remaining, failed.limit)).toBe(
      '0 of 10 free chats left today',
    );
  });

  it('keeps the last known allowance on other failures', () => {
    const failed = applyChatFailure(
      chatState({ messages: [user('Hello')], sending: true, remaining: 9 }),
      { code: 'NO_CAPACITY' },
    );

    expect(failed.remaining).toBe(9);
    expect(failed.error).toBe(
      'No worker is available to answer right now. Try again in a moment.',
    );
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
    expect(view.inputDisabled).toBe(false);
    expect(view.sendDisabled).toBe(true);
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

  it('never has an assistant message before a real successful reply', () => {
    const states = [
      chatState(),
      chatState({ messages: [user('Hello')], sending: true }),
      chatState({
        messages: [user('Hello')],
        error: 'Daily free chat limit reached. It resets at 00:00 UTC.',
      }),
      chatState({
        messages: [user('Hello')],
        error: 'Chat is unavailable right now. Try again in a moment.',
      }),
    ];

    for (const candidate of states) {
      expect(
        buildChatView(candidate, true).messages.some(
          (message) => message.role === 'assistant',
        ),
      ).toBe(false);
    }

    expect(
      buildChatView(
        chatState({ messages: [user('Hello'), assistant('Hi.')] }),
        true,
      ).messages.some((message) => message.role === 'assistant'),
    ).toBe(true);
  });
});

describe('Chat tab markup', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const panelStart = html.indexOf('id="panel-chat"');
  const panelEnd = html.indexOf('</section>', panelStart);
  const panel = html.slice(panelStart, panelEnd);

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

  it('declares a hidden, labelled tab panel with a polite transcript log', () => {
    expect(panel).toContain('role="tabpanel"');
    expect(panel).toContain('aria-labelledby="tab-chat"');
    expect(panel).toContain('hidden');
    expect(panel).toContain('role="log"');
    expect(panel).toContain('aria-live="polite"');
    expect(panel).toContain('aria-label="Chat transcript"');
    expect(panel).toContain('10 free chats/day');
    expect(panel).toContain('Uses no credits. Messages are not saved in the app.');
  });

  it('offers no spend, transfer, withdraw, buy, or token controls', () => {
    const creditsStart = html.indexOf('id="panel-credits"');
    const chatPanel = html.slice(panelStart, creditsStart);

    expect(chatPanel).not.toContain('$KONX');
    expect(chatPanel).not.toMatch(
      /\b(buy|sell|spend|transfer|withdraw|payout)\b/i,
    );
  });
});
