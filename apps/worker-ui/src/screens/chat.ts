import { api, type WorkerChatMessage } from '../api';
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
  inputDisabled: boolean;
  sendDisabled: boolean;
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

export function formatRemaining(remaining: number, limit: number): string {
  const safeLimit =
    Number.isFinite(limit) && limit > 0
      ? Math.trunc(limit)
      : CHAT_DAILY_LIMIT;
  const safeRemaining = Number.isFinite(remaining)
    ? Math.min(safeLimit, Math.max(0, Math.trunc(remaining)))
    : 0;
  return `${String(safeRemaining)} of ${String(safeLimit)} free chats left today`;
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

/**
 * Folds a failed request back into the transcript state. A 429 is the one
 * failure that also tells us the day's allowance: show zero rather than the
 * stale initial count. Every other failure keeps the last known count.
 */
export function applyChatFailure(state: ChatState, error: unknown): ChatState {
  return {
    ...state,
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
    inputDisabled,
    sendDisabled: !canSend,
  };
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
  const remainingLine = element<HTMLElement>(document, '#chat-remaining');
  const log = element<HTMLElement>(document, '#chat-log');
  const emptyNode = element<HTMLElement>(document, '#chat-empty');
  const statusLine = element<HTMLElement>(document, '#chat-status');
  const stoppedLine = element<HTMLElement>(document, '#chat-stopped');
  const form = element<HTMLFormElement>(document, '#chat-form');
  const input = element<HTMLTextAreaElement>(document, '#chat-input');
  const send = element<HTMLButtonElement>(document, '#chat-send');

  let state = createChatState();
  let workerRunning = false;
  let renderedMessages: readonly WorkerChatMessage[] | null = null;

  emptyNode.textContent = CHAT_EMPTY_TEXT;
  stoppedLine.textContent = CHAT_STOPPED_TEXT;

  const renderTranscript = (view: ChatView): void => {
    const bubbles = view.messages.map(bubbleFor);
    emptyNode.hidden = bubbles.length > 0;
    log.replaceChildren(emptyNode, ...bubbles);
    log.scrollTop = log.scrollHeight;
  };

  const render = (): void => {
    const view = buildChatView(state, workerRunning);

    // Status polls run every 2 s; only touch the transcript when a message was
    // actually added so scroll position and live-region announcements hold.
    if (state.messages !== renderedMessages) {
      renderTranscript(view);
      renderedMessages = state.messages;
    }

    if (remainingLine.textContent !== view.remainingText) {
      remainingLine.textContent = view.remainingText;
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

    const busy = view.sending ? 'true' : 'false';
    if (form.getAttribute('aria-busy') !== busy) {
      form.setAttribute('aria-busy', busy);
    }
  };

  const submit = async (): Promise<void> => {
    if (state.sending || !workerRunning || state.draft.trim().length === 0) {
      return;
    }

    const outgoing: WorkerChatMessage[] = [
      ...state.messages,
      { role: 'user', content: state.draft },
    ];
    state = { ...state, messages: outgoing, sending: true, error: null };
    render();

    try {
      const result = await api.workerChat(
        outgoing.map(({ role, content }) => ({ role, content })),
      );
      const output = result.output.trim();

      // The sidecar refuses empty replies upstream; keep the same honesty if
      // one ever slips through: no assistant bubble without real output.
      if (output.length === 0) {
        state = { ...state, sending: false, error: CHAT_UNAVAILABLE_TEXT };
        render();
        if (!input.disabled) {
          input.focus();
        }
        return;
      }

      state = {
        ...state,
        messages: [...outgoing, { role: 'assistant', content: output }],
        draft: '',
        sending: false,
        remaining: result.remaining,
        limit: result.limit,
        error: null,
      };
      input.value = '';
      render();
      input.focus();
    } catch (error) {
      // Keep the draft and the transcript so the user can try again by hand.
      // No automatic retry: the request may have consumed a real allowance.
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

  controller.subscribe((snapshot) => {
    workerRunning = chatWorkerRunning(snapshot);
    render();
  });
}
