import { api, type WorkerChatMessage, type WorkerChatResult } from '../api';
import type { Controller, StatusSnapshot } from '../controller';
import { element } from '../dom';

/**
 * Free worker chat (worker-chat design, Task 3). The transcript lives only in
 * this module's memory: no storage, no history request, and no assistant
 * bubble until the worker returns real output. The Tauri command keeps the
 * worker session out of the webview; this screen only ever sees the reply and
 * today's remaining allowance.
 *
 * Spends no credits and offers no buy/spend/transfer/withdraw control. The
 * daily allowance is server-enforced; the view model below is what the tests
 * pin so the copy and disabled states stay honest.
 */

export const CHAT_DAILY_LIMIT = 10;

/**
 * The core accepts at most 32 messages per chat call. Keep a small margin by
 * sending only the most recent 30 transcript turns; the visible transcript
 * remains complete in memory. With the 10-per-day allowance this cap is not
 * reached in normal use, but it keeps an unlucky run of failures well inside
 * the contract.
 */
export const CHAT_MAX_OUTGOING_MESSAGES = 30;

/**
 * Outgoing prompt characters for the whole request. The core accepts a finite
 * prompt; trimming oldest-first keeps the most recent turns inside that budget
 * while the visible transcript stays complete.
 */
export const CHAT_MAX_OUTGOING_CHARS = 6_000;

export const CHAT_EMPTY_TEXT =
  'Ask the network a question. Replies use your worker session, not an API key.';
export const CHAT_SENDING_TEXT = 'Sending…';
export const CHAT_STOPPED_TEXT = 'Start the worker to use free chat.';
export const CHAT_LIMIT_TEXT =
  'Daily free chat limit reached. It resets at 00:00 UTC.';
export const CHAT_NO_WORKER_TEXT =
  'No worker is available to answer right now. Try again in a moment.';
export const CHAT_UNAVAILABLE_TEXT =
  'Chat is unavailable right now. Try again in a moment.';
export const CHAT_EMPTY_REPLY_TEXT =
  'The worker returned no text. Your free message was not used.';
export const CHAT_CONTEXT_TEXT =
  'That conversation is too long. Start a new chat.';

/**
 * The Tauri shell reports a stopped supervisor as one of these states (or as
 * no status at all). `IDLE`/`EXECUTING` and the other live states keep the
 * composer enabled; a send may still fail honestly and is never auto-retried.
 */
const STOPPED_STATES = new Set(['DOWN', 'PAUSED', 'ERROR']);

export interface ChatState {
  messages: readonly WorkerChatMessage[];
  draft: string;
  sending: boolean;
  remaining: number;
  limit: number;
  /** User-facing sentence from `chatErrorMessage`, shown in the live region. */
  error: string | null;
}

export interface ChatView {
  messages: readonly WorkerChatMessage[];
  empty: boolean;
  stopped: boolean;
  sending: boolean;
  statusText: string;
  error: string | null;
  remainingText: string;
  /** The daily allowance chip, e.g. `10 free chats/day`. */
  limitText: string;
  inputDisabled: boolean;
  sendDisabled: boolean;
  /** The New chat button is inert while a request is in flight. */
  newChatDisabled: boolean;
}

export function createChatState(): ChatState {
  return {
    messages: [],
    draft: '',
    sending: false,
    remaining: CHAT_DAILY_LIMIT,
    limit: CHAT_DAILY_LIMIT,
    error: null,
  };
}

/** A live supervisor state enables the composer; stopped states do not. */
export function chatWorkerRunning(
  snapshot: Pick<StatusSnapshot, 'status'>,
): boolean {
  const status = snapshot.status;
  return status !== null && !STOPPED_STATES.has(status.state);
}

function normalizedLimit(limit: number): number {
  return Number.isFinite(limit) && limit > 0
    ? Math.trunc(limit)
    : CHAT_DAILY_LIMIT;
}

export function formatRemaining(remaining: number, limit: number): string {
  const safeLimit = normalizedLimit(limit);
  const safeRemaining = Number.isFinite(remaining)
    ? Math.min(safeLimit, Math.max(0, Math.trunc(remaining)))
    : 0;
  return `${String(safeRemaining)} of ${String(safeLimit)} free chats left today`;
}

/** The static allowance chip, refreshed from `result.limit` after success. */
export function formatChatLimit(limit: number): string {
  return `${String(normalizedLimit(limit))} free chats/day`;
}

/**
 * Maps the core's stable error code to one honest sentence. Never surfaces the
 * raw control-plane message, which may be technical and is not the user's
 * problem to decode. Unknown failures fall back to the generic unavailable
 * copy; nothing is retried automatically.
 */
export function chatErrorMessage(error: unknown): string {
  switch (chatErrorCode(error)) {
    case 'WORKER_CHAT_LIMIT_REACHED':
      return CHAT_LIMIT_TEXT;
    case 'NO_CAPACITY':
    case 'WORKER_NOT_ONLINE':
    case 'WORKER_CHAT_UNAVAILABLE':
      return CHAT_NO_WORKER_TEXT;
    case 'EMPTY_RESPONSE':
      return CHAT_EMPTY_REPLY_TEXT;
    case 'CONTEXT_LIMIT':
    case 'VALIDATION_FAILED':
      return CHAT_CONTEXT_TEXT;
    case 'NO_SESSION':
    case 'CHAT_FAILED':
    case 'STAGE_TIMEOUT':
    default:
      return CHAT_UNAVAILABLE_TEXT;
  }
}

/** Stable code from a serialized `CoreError` (or a bare code string). */
export function chatErrorCode(error: unknown): string | null {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : null;
  }
  return typeof error === 'string' ? error : null;
}

/** The visible state plus the capped payload for one outgoing chat call. */
export interface ChatSendStart {
  outgoing: WorkerChatMessage[];
  state: ChatState;
}

/**
 * Trims the outgoing payload to a character budget, dropping the oldest turns
 * first. The newest message is always kept even when it alone exceeds the
 * budget: the user just typed it, and the visible transcript never changes.
 */
export function capOutgoingChars(
  messages: readonly WorkerChatMessage[],
  maxChars: number = CHAT_MAX_OUTGOING_CHARS,
): WorkerChatMessage[] {
  const budget =
    Number.isFinite(maxChars) && maxChars > 0
      ? Math.trunc(maxChars)
      : CHAT_MAX_OUTGOING_CHARS;
  const kept: WorkerChatMessage[] = [];
  let used = 0;

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    const size = message.content.length;
    if (kept.length > 0 && used + size > budget) {
      break;
    }
    kept.push(message);
    used += size;
  }

  return kept.reverse();
}

/**
 * Starts one send: appends exactly one user message to the visible transcript,
 * keeps the draft until success, and caps only the request payload so an
 * unlucky string of failures can never exceed the core's prompt limits. The
 * caller must have checked that the worker is running.
 */
export function beginChatSend(
  state: ChatState,
  draft: string,
): ChatSendStart | null {
  if (state.sending || draft.trim().length === 0) {
    return null;
  }

  const messages: WorkerChatMessage[] = [
    ...state.messages,
    { role: 'user', content: draft },
  ];
  return {
    outgoing: capOutgoingChars(messages.slice(-CHAT_MAX_OUTGOING_MESSAGES)),
    state: { ...state, messages, draft, sending: true, error: null },
  };
}

/**
 * Starts a fresh conversation without touching the daily allowance: the
 * transcript, draft, sending flag, and error are cleared, while `remaining`
 * and `limit` are preserved.
 */
export function resetChat(state: ChatState): ChatState {
  return {
    ...state,
    messages: [],
    draft: '',
    sending: false,
    error: null,
  };
}

/**
 * Appends exactly one assistant message for trimmed non-empty output. Returns
 * null for an empty reply so the caller can route it through the same failure
 * path (no assistant bubble without real output, and the refunded attempt
 * leaves no orphan user bubble behind).
 */
export function applyChatSuccess(
  state: ChatState,
  result: WorkerChatResult,
): ChatState | null {
  const output = result.output.trim();
  if (output.length === 0) {
    return null;
  }

  return {
    ...state,
    messages: [...state.messages, { role: 'assistant', content: output }],
    draft: '',
    sending: false,
    remaining: result.remaining,
    limit: result.limit,
    error: null,
  };
}

/**
 * Folds a failed request back into the transcript state. The just-appended
 * user message is removed while its draft is kept, so a manual retry sends one
 * copy of the text instead of duplicating it in the visible transcript. A 429
 * is the one failure that also tells us the day's allowance: show zero rather
 * than the stale initial count. Every other failure keeps the last known count.
 */
export function applyChatFailure(state: ChatState, error: unknown): ChatState {
  const pending = state.messages.at(-1);
  const removePending =
    state.sending &&
    pending !== undefined &&
    pending.role === 'user' &&
    pending.content === state.draft;

  return {
    ...state,
    messages: removePending ? state.messages.slice(0, -1) : state.messages,
    sending: false,
    error: chatErrorMessage(error),
    remaining:
      chatErrorCode(error) === 'WORKER_CHAT_LIMIT_REACHED'
        ? 0
        : state.remaining,
  };
}

export function buildChatView(
  state: ChatState,
  workerRunning: boolean,
): ChatView {
  const stopped = !workerRunning;
  const inputDisabled = stopped || state.sending;
  const canSend = !inputDisabled && state.draft.trim().length > 0;

  return {
    messages: state.messages,
    empty: state.messages.length === 0,
    stopped,
    sending: state.sending,
    statusText: state.sending ? CHAT_SENDING_TEXT : '',
    error: state.error,
    remainingText: formatRemaining(state.remaining, state.limit),
    limitText: formatChatLimit(state.limit),
    inputDisabled,
    sendDisabled: !canSend,
    newChatDisabled: state.sending,
  };
}

/** How to update the transcript DOM after one chat state change. */
export interface ChatRenderPlan {
  /** The previous nodes cannot be kept; rebuild from the current messages. */
  reset: boolean;
  /** New bubbles to append after the already-rendered prefix. */
  appended: readonly WorkerChatMessage[];
}

function sameMessage(
  left: WorkerChatMessage,
  right: WorkerChatMessage,
): boolean {
  return left.role === right.role && left.content === right.content;
}

/**
 * Keeps the transcript append-only during normal use: a send adds one user
 * message and a success adds one assistant message, so existing nodes are
 * never recreated (no replayed entry animations or whole-log live-region
 * announcements). A failure removes its pending user bubble, which produces a
 * reset/rebuild; a new conversation would too.
 */
export function planChatRender(
  rendered: readonly WorkerChatMessage[],
  messages: readonly WorkerChatMessage[],
): ChatRenderPlan {
  const isExtension =
    messages.length >= rendered.length &&
    rendered.every((message, index) => sameMessage(message, messages[index]));

  if (isExtension) {
    return {
      reset: false,
      appended: messages.slice(rendered.length),
    };
  }
  return { reset: true, appended: messages };
}

function bubbleFor(message: WorkerChatMessage): HTMLElement {
  const row = document.createElement('div');
  row.className = `chat-message chat-message--${message.role}`;

  const label = document.createElement('span');
  label.className = 'chat-message__label';
  label.textContent = message.role === 'user' ? 'You' : 'KONX worker';

  const bubble = document.createElement('p');
  bubble.className = 'chat-bubble';
  bubble.textContent = message.content;

  row.append(label, bubble);
  return row;
}

export function mountChat(controller: Controller): void {
  const panel = element<HTMLElement>(document, '#panel-chat');
  const remainingLine = element<HTMLElement>(document, '#chat-remaining');
  const limitChip = element<HTMLElement>(document, '#chat-limit-chip');
  const log = element<HTMLElement>(document, '#chat-log');
  const emptyNode = element<HTMLElement>(document, '#chat-empty');
  const statusLine = element<HTMLElement>(document, '#chat-status');
  const stoppedLine = element<HTMLElement>(document, '#chat-stopped');
  const form = element<HTMLFormElement>(document, '#chat-form');
  const input = element<HTMLTextAreaElement>(document, '#chat-input');
  const send = element<HTMLButtonElement>(document, '#chat-send');
  const newChat = element<HTMLButtonElement>(document, '#chat-new');

  let state = createChatState();
  let workerRunning = false;
  let renderedMessages: readonly WorkerChatMessage[] = [];

  emptyNode.textContent = CHAT_EMPTY_TEXT;
  stoppedLine.textContent = CHAT_STOPPED_TEXT;

  const scrollToLatest = (): void => {
    log.scrollTop = log.scrollHeight;
  };

  const renderTranscript = (view: ChatView): void => {
    const plan = planChatRender(renderedMessages, view.messages);
    if (plan.reset) {
      emptyNode.hidden = view.messages.length > 0;
      log.replaceChildren(emptyNode, ...plan.appended.map(bubbleFor));
    } else if (plan.appended.length > 0) {
      emptyNode.hidden = true;
      log.append(...plan.appended.map(bubbleFor));
    }
    renderedMessages = view.messages;
    scrollToLatest();
  };

  const render = (): void => {
    const view = buildChatView(state, workerRunning);

    // Status polls run every 2 s; only touch the transcript when messages
    // changed, and then only append the new bubbles.
    if (state.messages !== renderedMessages) {
      renderTranscript(view);
    }

    if (remainingLine.textContent !== view.remainingText) {
      remainingLine.textContent = view.remainingText;
    }
    if (limitChip.textContent !== view.limitText) {
      limitChip.textContent = view.limitText;
    }

    const statusText = view.error ?? view.statusText;
    if (statusLine.textContent !== statusText) {
      statusLine.textContent = statusText;
    }
    const statusKind = view.error !== null ? 'error' : view.sending ? 'sending' : '';
    if (statusLine.dataset.kind !== statusKind) {
      statusLine.dataset.kind = statusKind;
    }

    const stoppedHidden = !view.stopped;
    if (stoppedLine.hidden !== stoppedHidden) {
      stoppedLine.hidden = stoppedHidden;
    }
    if (input.disabled !== view.inputDisabled) {
      input.disabled = view.inputDisabled;
    }
    if (send.disabled !== view.sendDisabled) {
      send.disabled = view.sendDisabled;
    }
    if (newChat.disabled !== view.newChatDisabled) {
      newChat.disabled = view.newChatDisabled;
    }

    const busy = view.sending ? 'true' : 'false';
    if (form.getAttribute('aria-busy') !== busy) {
      form.setAttribute('aria-busy', busy);
    }
  };

  const submit = async (): Promise<void> => {
    if (state.sending || !workerRunning) {
      return;
    }

    const start = beginChatSend(state, state.draft);
    if (start === null) {
      return;
    }
    state = start.state;
    render();

    try {
      const result = await api.workerChat(start.outgoing);
      const next = applyChatSuccess(state, result);

      // The sidecar refuses empty replies upstream; keep the same honesty if
      // one ever slips through: no assistant bubble without real output.
      if (next === null) {
        state = applyChatFailure(state, { code: 'CHAT_FAILED' });
        render();
        if (!input.disabled) {
          input.focus();
        }
        return;
      }

      state = next;
      input.value = '';
      render();
      if (!input.disabled) {
        input.focus();
      }
    } catch (error) {
      // Keep the draft but remove the pending user bubble so a manual retry
      // cannot duplicate the message. No automatic retry: the request may have
      // consumed a real allowance.
      state = applyChatFailure(state, error);
      render();
      if (!input.disabled) {
        input.focus();
      }
    }
  };

  input.addEventListener('input', () => {
    state = { ...state, draft: input.value };
    render();
  });

  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) {
      return;
    }
    event.preventDefault();
    form.requestSubmit();
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void submit();
  });

  newChat.addEventListener('click', () => {
    if (state.sending) {
      return;
    }
    state = resetChat(state);
    input.value = '';
    render();
    if (!input.disabled) {
      input.focus();
    }
  });

  // A reply can arrive while another tab is showing. The hidden log has no
  // useful scrollHeight, so wait until the Chat panel becomes visible and then
  // pin the transcript to the newest bubble.
  const visibility = new MutationObserver(() => {
    if (!panel.hidden) {
      window.requestAnimationFrame(scrollToLatest);
    }
  });
  visibility.observe(panel, { attributes: true, attributeFilter: ['hidden'] });

  controller.subscribe((snapshot) => {
    workerRunning = chatWorkerRunning(snapshot);
    render();
  });
}
