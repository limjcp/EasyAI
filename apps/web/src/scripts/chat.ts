import type { PublicStatus } from '../lib/public-api';
import {
  effectivePublicStatus,
  refreshPublicStatus,
  subscribePublicStatus,
} from './status';

const CHAT_MODEL = 'lfm3/r1';
const CHAT_ENDPOINT = '/v1/chat/completions';
const STATUS_MODEL_KEY = 'lfm3';
const MAX_TOKENS = 512;
/**
 * Outgoing-history token budget, using the server's estimate
 * (`ceil(content.length / 4)` per message; the server rejects over 2048).
 * 1500 keeps headroom under that cap. Only the outbound snapshot is
 * truncated — the displayed transcript is unchanged.
 */
const HISTORY_TOKEN_BUDGET = 1500;
const KEY_STORAGE = 'easyai-chat-key';
const NEAR_BOTTOM_PX = 96;

type CapacityMode = 'checking' | 'available' | 'none' | 'unknown' | 'delayed';
type MessageRole = 'user' | 'assistant';
type MessageState = 'streaming' | 'done' | 'stopped' | 'interrupted' | 'failed';

interface ChatMessage {
  role: MessageRole;
  content: string;
  state: MessageState;
  element?: HTMLElement;
  text?: HTMLElement;
  stateLabel?: HTMLElement;
}

interface Capacity {
  mode: CapacityMode;
  modelWorkers: number;
}

interface ApiFailure {
  code?: string;
  message?: string;
}

const CAPACITY_COPY: Record<Exclude<CapacityMode, 'available'>, string> = {
  checking: 'Checking network capacity…',
  none: 'No contributor is online right now. Try again when the network has capacity.',
  unknown: 'Checking network capacity is unavailable right now.',
  delayed: 'Network data is delayed. Capacity may be out of date.',
};

const MESSAGE_STATE_COPY: Partial<Record<MessageState, string>> = {
  stopped: 'Stopped.',
  interrupted: 'Response interrupted.',
  failed: 'Failed',
};

const NO_WORKER_FOR_REQUEST = 'No worker was available for this request.';

/** Server-compatible estimate: `ceil(chars / 4)` per message. */
function estimateMessageTokens(
  messages: ReadonlyArray<{ content: string }>,
): number {
  return messages.reduce(
    (total, message) => total + Math.ceil(message.content.length / 4),
    0,
  );
}

/**
 * Newest suffix of `messages` within `HISTORY_TOKEN_BUDGET`: drop oldest
 * messages first until the estimate fits. The last message (the final user
 * turn) is always kept, even if it alone is over budget.
 */
function truncateHistoryToTokenBudget<T extends { content: string }>(
  messages: readonly T[],
): T[] {
  let totalTokens = estimateMessageTokens(messages);
  let start = 0;
  while (start < messages.length - 1 && totalTokens > HISTORY_TOKEN_BUDGET) {
    totalTokens -= Math.ceil(messages[start].content.length / 4);
    start += 1;
  }
  return messages.slice(start);
}

function must<T extends Element>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);
  if (!element) throw new Error(`Chat page markup is missing ${selector}`);
  return element;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function readStoredKey(): string {
  try {
    return sessionStorage.getItem(KEY_STORAGE) ?? '';
  } catch {
    return '';
  }
}

function writeStoredKey(value: string): void {
  try {
    if (value) sessionStorage.setItem(KEY_STORAGE, value);
    else sessionStorage.removeItem(KEY_STORAGE);
  } catch {
    /* Storage can be unavailable; the field still works for this session. */
  }
}

function evaluateCapacity(
  status: PublicStatus | null,
  hasStatusResult: boolean,
): Capacity {
  if (!hasStatusResult) return { mode: 'checking', modelWorkers: 0 };

  const level = effectivePublicStatus(status);
  const model = status?.models.find((entry) => entry.key === STATUS_MODEL_KEY);
  const modelWorkers = model?.activeWorkers ?? 0;

  if (level === 'unknown') return { mode: 'unknown', modelWorkers };
  if (level === 'delayed') return { mode: 'delayed', modelWorkers };

  if (
    level !== 'operational' ||
    !status ||
    status.workers.active <= 0 ||
    modelWorkers <= 0
  ) {
    return { mode: 'none', modelWorkers };
  }

  return { mode: 'available', modelWorkers };
}

function capacityText(capacity: Capacity): string {
  if (capacity.mode === 'available') {
    const count = capacity.modelWorkers;
    return `Capacity available · ${count} ${count === 1 ? 'worker' : 'workers'} serving LFM3`;
  }
  return CAPACITY_COPY[capacity.mode];
}

async function readFailure(response: Response): Promise<ApiFailure> {
  try {
    const payload: unknown = await response.json();
    if (!isRecord(payload) || !isRecord(payload.error)) return {};
    const { code, message } = payload.error;
    return {
      code: typeof code === 'string' ? code : undefined,
      message: typeof message === 'string' && message.length > 0 ? message : undefined,
    };
  } catch {
    return {};
  }
}

/**
 * Wire up the invite-only chat surface.
 *
 * The page never invents capacity or replies: the composer stays disabled until
 * the shared status snapshot reports an operational network, active workers,
 * and a live `lfm3` worker. Sends are re-checked against the latest snapshot,
 * and a pre-stream `503 NO_CAPACITY` asks the shared poller for a fresh check.
 */
export function startChatPage(root: HTMLElement): () => void {
  const form = must<HTMLFormElement>(root, '[data-chat-form]');
  const keyInput = must<HTMLInputElement>(root, '[data-chat-key]');
  const forgetButton = must<HTMLButtonElement>(root, '[data-chat-forget]');
  const newChatButton = must<HTMLButtonElement>(root, '[data-chat-new]');
  const capacityLine = must<HTMLElement>(root, '[data-chat-capacity]');
  const capacityLabel = must<HTMLElement>(root, '[data-chat-capacity-text]');
  const liveRegion = must<HTMLElement>(root, '[data-chat-live]');
  const log = must<HTMLElement>(root, '[data-chat-log]');
  const emptyState = must<HTMLElement>(root, '[data-chat-empty]');
  const errorRegion = must<HTMLElement>(root, '[data-chat-error]');
  const input = must<HTMLTextAreaElement>(root, '[data-chat-input]');
  const hint = must<HTMLElement>(root, '[data-chat-hint]');
  const sendButton = must<HTMLButtonElement>(root, '[data-chat-send]');
  const stopButton = must<HTMLButtonElement>(root, '[data-chat-stop]');

  let messages: ChatMessage[] = [];
  let latestStatus: PublicStatus | null = null;
  let hasStatusResult = false;
  let capacity: Capacity = evaluateCapacity(null, false);
  let streaming = false;
  let controller: AbortController | null = null;
  let generation = 0;

  keyInput.value = readStoredKey();

  const announce = (message: string): void => {
    liveRegion.textContent = message;
  };

  const setError = (message: string): void => {
    if (!message) {
      errorRegion.textContent = '';
      errorRegion.hidden = true;
      return;
    }
    errorRegion.hidden = false;
    errorRegion.textContent = '';
    errorRegion.textContent = message;
  };

  const syncEmptyState = (): void => {
    emptyState.hidden = messages.length > 0;
  };

  const renderCapacity = (): void => {
    const text = capacityText(capacity);
    capacityLine.dataset.level = capacity.mode;
    if (capacityLabel.textContent !== text) capacityLabel.textContent = text;
  };

  const updateComposer = (): void => {
    const keyPresent = keyInput.value.trim().length > 0;
    const capacityReady = capacity.mode === 'available';
    const hasDraft = input.value.trim().length > 0;

    input.disabled = !capacityReady;
    sendButton.disabled = streaming || !capacityReady || !keyPresent || !hasDraft;
    stopButton.hidden = !streaming;

    if (!keyPresent) {
      hint.textContent = 'Enter your API key to start.';
    } else if (!capacityReady) {
      hint.textContent = 'Messaging is paused until capacity is available.';
    } else if (streaming) {
      hint.textContent = 'Streaming a response. Stop keeps what has arrived.';
    } else {
      hint.textContent = 'Enter sends · Shift+Enter adds a line';
    }
  };

  const isNearBottom = (): boolean =>
    log.scrollHeight - log.scrollTop - log.clientHeight <= NEAR_BOTTOM_PX;

  const scrollToBottom = (smooth: boolean): void => {
    const behavior: ScrollBehavior =
      smooth && !prefersReducedMotion() ? 'smooth' : 'auto';
    log.scrollTo({ top: log.scrollHeight, behavior });
  };

  const renderMessageState = (message: ChatMessage): void => {
    const label = message.stateLabel;
    if (!label || !message.element) return;

    const copy = MESSAGE_STATE_COPY[message.state] ?? '';
    label.textContent = copy;
    label.hidden = copy === '';
    message.element.dataset.state = message.state;
    message.element.dataset.streaming =
      message.state === 'streaming' ? 'true' : 'false';
  };

  const createMessageElement = (message: ChatMessage): HTMLElement => {
    const article = document.createElement('article');
    article.className = 'chat-msg';
    article.dataset.chatMessage = '';
    article.dataset.role = message.role;

    const meta = document.createElement('div');
    meta.className = 'chat-msg__meta';

    const role = document.createElement('span');
    role.className = 'chat-msg__role';
    role.textContent = message.role === 'user' ? 'You' : 'LFM3';

    const state = document.createElement('span');
    state.className = 'chat-msg__state';
    state.hidden = true;

    meta.append(role, state);

    const body = document.createElement('div');
    body.className = 'chat-msg__body';

    const text = document.createElement('p');
    text.className = 'chat-msg__text';
    text.textContent = message.content;

    body.append(text);
    article.append(meta, body);

    message.element = article;
    message.text = text;
    message.stateLabel = state;
    renderMessageState(message);

    return article;
  };

  const pushMessage = (role: MessageRole, content: string): ChatMessage => {
    const message: ChatMessage = {
      role,
      content,
      state: role === 'assistant' ? 'streaming' : 'done',
    };
    messages.push(message);
    log.append(createMessageElement(message));
    syncEmptyState();
    return message;
  };

  const dropMessage = (message: ChatMessage): void => {
    message.element?.remove();
    message.element = undefined;
    message.text = undefined;
    message.stateLabel = undefined;
    messages = messages.filter((entry) => entry !== message);
    syncEmptyState();
  };

  const announceMessageState = (state: MessageState): void => {
    if (state === 'done') announce('Response complete.');
    else if (state === 'stopped') announce('Response stopped.');
    else if (state === 'interrupted') announce('Response interrupted.');
  };

  const processStreamLine = (
    line: string,
    assistant: ChatMessage,
  ): 'continue' | 'done' | 'error' => {
    if (!line.startsWith('data:')) return 'continue';

    const data = line.slice(5).trimStart();
    if (!data) return 'continue';
    if (data === '[DONE]') return 'done';

    let payload: unknown;
    try {
      payload = JSON.parse(data);
    } catch {
      return 'continue';
    }
    if (!isRecord(payload)) return 'continue';

    if (isRecord(payload.error)) {
      const rawMessage =
        typeof payload.error.message === 'string' ? payload.error.message : '';
      const rawCode =
        typeof payload.error.code === 'string' ? payload.error.code : '';
      const message =
        rawMessage.length > 0
          ? rawMessage
          : rawCode.length > 0
            ? `The response failed (${rawCode}).`
            : 'The response failed.';
      setError(message);
      return 'error';
    }

    if (!Array.isArray(payload.choices)) return 'continue';
    const choice = payload.choices[0];
    if (!isRecord(choice) || !isRecord(choice.delta)) return 'continue';

    const content = choice.delta.content;
    if (typeof content !== 'string' || content.length === 0) return 'continue';

    const stickToBottom = isNearBottom();
    assistant.content += content;
    if (assistant.text) assistant.text.textContent = assistant.content;
    if (stickToBottom) scrollToBottom(false);

    return 'continue';
  };

  const clearError = (): void => setError('');

  const send = async (): Promise<void> => {
    if (streaming) return;

    const sendHadFocus = document.activeElement === sendButton;
    clearError();

    const apiKey = keyInput.value.trim();
    if (!apiKey) {
      updateComposer();
      keyInput.focus();
      return;
    }

    const content = input.value.trim();
    if (!content) return;

    capacity = evaluateCapacity(latestStatus, hasStatusResult);
    renderCapacity();
    if (capacity.mode !== 'available') {
      updateComposer();
      return;
    }

    // Resent history = completed turns only (user turns are `done`;
    // streaming/stopped/interrupted/failed assistant partials never resend).
    // Truncation applies to this outbound snapshot, not the transcript.
    const history = messages
      .filter(
        (message) =>
          message.state === 'done' && message.content.length > 0,
      )
      .map((message) => ({ role: message.role, content: message.content }));
    const candidates: Array<{ role: MessageRole; content: string }> = [
      ...history,
      { role: 'user', content },
    ];
    const outgoingMessages = truncateHistoryToTokenBudget(candidates);

    const stickToBottom = isNearBottom();
    pushMessage('user', content);
    input.value = '';

    const assistant = pushMessage('assistant', '');
    if (stickToBottom) scrollToBottom(false);

    streaming = true;
    const runGeneration = ++generation;
    const abort = new AbortController();
    controller = abort;
    updateComposer();
    if (sendHadFocus) {
      if (!stopButton.hidden) stopButton.focus();
      else if (!input.disabled) input.focus();
    }
    announce('Message sent. Waiting for a response.');

    try {
      const response = await fetch(CHAT_ENDPOINT, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
          accept: 'text/event-stream',
        },
        body: JSON.stringify({
          model: CHAT_MODEL,
          messages: outgoingMessages,
          stream: true,
          max_tokens: MAX_TOKENS,
        }),
        signal: abort.signal,
      });

      if (runGeneration !== generation) return;

      if (!response.ok) {
        const failure = await readFailure(response);
        if (runGeneration !== generation) return;

        if (response.status === 401) {
          setError('That API key was not accepted.');
        } else if (response.status === 429) {
          setError(failure.message ?? 'Rate limit reached. Try again shortly.');
        } else if (response.status === 503 && failure.code === 'NO_CAPACITY') {
          setError(NO_WORKER_FOR_REQUEST);
          refreshPublicStatus();
        } else {
          setError(failure.message ?? `The request failed (${response.status}).`);
        }

        dropMessage(assistant);
        return;
      }

      const reader = response.body?.getReader();
      if (!reader) {
        assistant.state = 'failed';
        setError('The response stream could not be read.');
        return;
      }

      const decoder = new TextDecoder();
      let buffer = '';
      let sawDone = false;
      let streamFailed = false;

      const drain = (): 'continue' | 'done' | 'error' => {
        let outcome: 'continue' | 'done' | 'error' = 'continue';
        let newline = buffer.indexOf('\n');

        while (newline >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, '');
          buffer = buffer.slice(newline + 1);
          const result = processStreamLine(line, assistant);
          if (result !== 'continue') {
            outcome = result;
            break;
          }
          newline = buffer.indexOf('\n');
        }

        return outcome;
      };

      while (true) {
        const { done, value } = await reader.read();
        if (runGeneration !== generation) {
          await reader.cancel().catch(() => undefined);
          return;
        }
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const outcome = drain();
        if (outcome === 'done') {
          sawDone = true;
          break;
        }
        if (outcome === 'error') {
          streamFailed = true;
          break;
        }
      }

      if (runGeneration === generation) {
        if (!sawDone && !streamFailed) {
          buffer += decoder.decode();
          const outcome = drain();

          if (outcome === 'done') {
            sawDone = true;
          } else if (outcome === 'error') {
            streamFailed = true;
          } else {
            const rest = buffer.trim();
            if (rest) {
              const result = processStreamLine(rest, assistant);
              if (result === 'done') sawDone = true;
              else if (result === 'error') streamFailed = true;
            }
          }
        }

        await reader.cancel().catch(() => undefined);

        if (sawDone) assistant.state = 'done';
        else if (streamFailed) assistant.state = 'failed';
        else if (abort.signal.aborted) assistant.state = 'stopped';
        else assistant.state = 'interrupted';
      }
    } catch {
      if (runGeneration !== generation) return;
      if (abort.signal.aborted) {
        assistant.state = 'stopped';
      } else {
        assistant.state = 'failed';
        setError('The connection to the API failed. Try again.');
      }
    } finally {
      if (runGeneration === generation) {
        const stopHadFocus = document.activeElement === stopButton;
        controller = null;
        streaming = false;
        renderMessageState(assistant);
        updateComposer();
        if (stopHadFocus) {
          if (!input.disabled) input.focus();
          else log.focus();
        }
        announceMessageState(assistant.state);
      }
    }
  };

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void send();
  });

  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    void send();
  });

  input.addEventListener('input', updateComposer);

  keyInput.addEventListener('input', () => {
    writeStoredKey(keyInput.value);
    updateComposer();
  });

  forgetButton.addEventListener('click', () => {
    keyInput.value = '';
    writeStoredKey('');
    clearError();
    updateComposer();
    keyInput.focus();
  });

  newChatButton.addEventListener('click', () => {
    generation += 1;
    controller?.abort();
    controller = null;
    streaming = false;
    messages = [];
    log.replaceChildren(emptyState);
    syncEmptyState();
    clearError();
    input.value = '';
    announce('');
    updateComposer();
    if (!input.disabled) input.focus();
  });

  stopButton.addEventListener('click', () => {
    controller?.abort();
  });

  renderCapacity();
  syncEmptyState();
  updateComposer();

  const stopStatus = subscribePublicStatus((status) => {
    hasStatusResult = true;
    latestStatus = status;
    capacity = evaluateCapacity(status, true);
    renderCapacity();
    updateComposer();
  });

  return () => {
    stopStatus();
    controller?.abort();
    controller = null;
    streaming = false;
  };
}
