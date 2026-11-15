export interface EnrollTokenSuccess {
  ok: true;
  token: string;
  expiresAt: string;
}

export interface EnrollTokenFailure {
  ok: false;
  code: string;
  message: string;
}

export type EnrollTokenResult = EnrollTokenSuccess | EnrollTokenFailure;

export const ENROLL_TOKEN_PATH = '/v1/worker/enroll-token';

const GENERIC_ERROR = 'Something went wrong. Try again.';

const ERROR_MESSAGES: Record<string, string> = {
  RATE_LIMITED: 'Too many tokens requested from this IP address. Try again in about an hour.',
  ENROLL_UNAVAILABLE: 'Enrollment is temporarily unavailable. Try again in a minute.',
  NETWORK: 'Could not reach the server. Check your connection and try again.',
  BAD_RESPONSE: 'The server sent an unexpected response. Try again.',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorCodeFrom(body: unknown): string | null {
  if (!isRecord(body) || !isRecord(body.error)) return null;
  return typeof body.error.code === 'string' ? body.error.code : null;
}

function failure(code: string): EnrollTokenFailure {
  return {
    ok: false,
    code,
    message: ERROR_MESSAGES[code] ?? GENERIC_ERROR,
  };
}

function parseSuccess(body: unknown): EnrollTokenSuccess | null {
  if (!isRecord(body)) return null;

  const token = body.token;
  const expiresAt = body.expiresAt;

  if (typeof token !== 'string' || token === '' || !token.startsWith('enr_')) return null;
  if (typeof expiresAt !== 'string' || Number.isNaN(Date.parse(expiresAt))) return null;

  return { ok: true, token, expiresAt };
}

/**
 * Ask the same origin for a single-use enrollment token.
 *
 * The response is the only place the token exists on this page. It is never
 * sent anywhere else, written to storage, or logged.
 */
export async function requestEnrollmentToken(
  fetchImpl: typeof fetch = fetch,
): Promise<EnrollTokenResult> {
  let response: Response;
  try {
    // The endpoint requires a JSON request: the empty object is intentional
    // and keeps the call non-simple for cross-site requests.
    response = await fetchImpl(ENROLL_TOKEN_PATH, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: '{}',
    });
  } catch {
    return failure('NETWORK');
  }

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    /* A proxy or outage page is not JSON; use the status code below. */
  }

  if (response.status === 201) {
    return parseSuccess(body) ?? failure('BAD_RESPONSE');
  }

  const code =
    errorCodeFrom(body) ??
    (response.status === 429
      ? 'RATE_LIMITED'
      : response.status === 503
        ? 'ENROLL_UNAVAILABLE'
        : `HTTP_${response.status}`);

  return failure(code);
}

function formatExpiry(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;

  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
}

/**
 * Wire the enrollment panel under `root` (or the document).
 *
 * The token is only held in the read-only field for as long as the page is
 * open. Success moves focus to the token; failures move focus to the alert.
 */
export function initEnrollPanel(root: ParentNode = document): void {
  const panel = root.querySelector<HTMLElement>('[data-enroll-panel]');
  const request = panel?.querySelector<HTMLButtonElement>('[data-enroll-request]');
  if (!panel || !request || request.dataset.enrollReady === 'true') return;
  request.dataset.enrollReady = 'true';

  const status = panel.querySelector<HTMLElement>('[data-enroll-status]');
  const error = panel.querySelector<HTMLElement>('[data-enroll-error]');
  const result = panel.querySelector<HTMLElement>('[data-enroll-result]');
  const tokenField = panel.querySelector<HTMLInputElement>('[data-enroll-token]');
  const expiry = panel.querySelector<HTMLTimeElement>('[data-enroll-expiry]');
  const copy = panel.querySelector<HTMLButtonElement>('[data-enroll-copy]');

  if (!status || !error || !result || !tokenField || !expiry || !copy) return;

  let busy = false;
  let requestLabel = request.textContent?.trim() || 'Get enrollment token';
  let copyTimer: number | undefined;

  const announce = (message: string): void => {
    status.textContent = message;
  };

  const setBusy = (value: boolean): void => {
    busy = value;
    if (value) {
      panel.setAttribute('aria-busy', 'true');
      request.disabled = true;
      request.textContent = 'Requesting…';
    } else {
      panel.removeAttribute('aria-busy');
      request.disabled = false;
      request.textContent = requestLabel;
    }
  };

  const resetCopy = (): void => {
    if (copyTimer !== undefined) window.clearTimeout(copyTimer);
    copyTimer = undefined;
    copy.textContent = 'Copy';
    copy.setAttribute('aria-label', 'Copy enrollment token');
    delete copy.dataset.state;
  };

  request.addEventListener('click', async () => {
    if (busy) return;

    error.hidden = true;
    error.textContent = '';
    result.hidden = true;
    tokenField.value = '';
    expiry.removeAttribute('datetime');
    expiry.textContent = '';
    resetCopy();

    setBusy(true);
    announce('Requesting an enrollment token.');

    const response = await requestEnrollmentToken();
    if (!panel.isConnected) return;

    setBusy(false);

    if (response.ok) {
      const readableExpiry = formatExpiry(response.expiresAt);

      tokenField.value = response.token;
      expiry.dateTime = response.expiresAt;
      expiry.textContent = readableExpiry;
      result.hidden = false;
      request.hidden = true;

      announce(
        `Enrollment token issued. Expires ${readableExpiry}. Copy it now; it is shown once.`,
      );
      tokenField.focus();
      tokenField.setSelectionRange(0, 0);
      window.requestAnimationFrame(() => {
        tokenField.scrollLeft = 0;
      });
      return;
    }

    requestLabel = 'Try again';
    request.hidden = false;
    request.textContent = requestLabel;

    announce('');
    error.textContent = response.message;
    error.hidden = false;
    error.focus();
  });

  copy.addEventListener('click', async () => {
    if (tokenField.value === '') return;

    try {
      await navigator.clipboard.writeText(tokenField.value);
    } catch {
      tokenField.focus();
      tokenField.select();
      announce('Copy failed. The token is selected; copy it with your keyboard.');
      return;
    }

    announce('Copied');
    copy.textContent = 'Copied';
    copy.setAttribute('aria-label', 'Copied enrollment token');
    copy.dataset.state = 'copied';

    if (copyTimer !== undefined) window.clearTimeout(copyTimer);
    copyTimer = window.setTimeout(() => {
      resetCopy();
      if (status.textContent === 'Copied') announce('');
    }, 2000);
  });
}
