export type WaitlistAudience = 'api' | 'contributor' | 'both';

export interface WaitlistPayload {
  email: string;
  audience: WaitlistAudience;
  tier?: string;
  os?: string;
  gpu?: string;
  note?: string;
  source: string;
  consent: boolean;
  website?: string;
}

export type WaitlistSubmitResult =
  | { ok: true }
  | { ok: false; code: string; message: string };

const GENERIC_ERROR = 'Something went wrong. Try again.';

const ERROR_MESSAGES: Record<string, string> = {
  INVALID_EMAIL: 'Enter a valid email address.',
  INVALID_REQUEST: 'Check the form fields and try again.',
  CONSENT_REQUIRED: 'Please agree to be contacted about your request.',
  RATE_LIMITED: 'Too many requests. Try again in a few minutes.',
  WAITLIST_UNAVAILABLE: 'The waitlist is temporarily unavailable. Try again later.',
  NETWORK: 'Could not reach the server. Check your connection and try again.',
};

const AUDIENCES: readonly WaitlistAudience[] = ['api', 'contributor', 'both'];

type WaitlistMode = 'api' | 'both';

function formMode(form: HTMLFormElement): WaitlistMode {
  return form.dataset.waitlistMode === 'api' ? 'api' : 'both';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorCodeFrom(body: unknown): string | null {
  if (!isRecord(body) || !isRecord(body.error)) return null;
  return typeof body.error.code === 'string' ? body.error.code : null;
}

/**
 * Submit an access request to `POST /v1/waitlist`.
 *
 * Network and contract failures become readable codes so the caller can show
 * an inline message. Success is only reported when the server returns
 * `{ ok: true }`; a malformed 2xx response is treated as an error.
 */
export async function submitWaitlist(
  payload: WaitlistPayload,
): Promise<WaitlistSubmitResult> {
  let response: Response;
  try {
    response = await fetch('/v1/waitlist', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
  } catch {
    return { ok: false, code: 'NETWORK', message: ERROR_MESSAGES.NETWORK };
  }

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    /* A proxy or outage page is not JSON; use the status code below. */
  }

  if (response.ok && isRecord(body) && body.ok === true) {
    return { ok: true };
  }

  const code =
    errorCodeFrom(body) ??
    (response.status === 429 ? 'RATE_LIMITED' : `HTTP_${response.status}`);

  return {
    ok: false,
    code,
    message: ERROR_MESSAGES[code] ?? GENERIC_ERROR,
  };
}

function field(form: HTMLFormElement, name: string): HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null {
  return form.querySelector<
    HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
  >(`[name="${name}"]`);
}

function errorElement(form: HTMLFormElement, name: string): HTMLElement | null {
  return form.querySelector<HTMLElement>(`[data-error-for="${name}"]`);
}

function setFieldError(form: HTMLFormElement, name: string, message: string): boolean {
  const control = field(form, name);
  const error = errorElement(form, name);
  if (!control || !error) return false;

  error.textContent = message;
  error.hidden = false;
  control.setAttribute('aria-invalid', 'true');
  control.setAttribute('aria-describedby', error.id);
  return true;
}

function clearErrors(form: HTMLFormElement): void {
  form.querySelectorAll<HTMLElement>('[data-error-for]').forEach((element) => {
    element.textContent = '';
    element.hidden = true;
  });
  form.querySelectorAll<HTMLElement>('[aria-invalid="true"]').forEach((element) => {
    element.removeAttribute('aria-invalid');
  });

  const summary = form.querySelector<HTMLElement>('[data-waitlist-form-error]');
  if (summary) {
    summary.textContent = '';
    summary.hidden = true;
  }
}

function showFormError(form: HTMLFormElement, message: string): void {
  const summary = form.querySelector<HTMLElement>('[data-waitlist-form-error]');
  if (!summary) return;
  summary.textContent = message;
  summary.hidden = false;
  summary.focus();
}

function validate(form: HTMLFormElement): HTMLElement | null {
  clearErrors(form);

  const firstInvalid: HTMLElement[] = [];

  const email = field(form, 'email') as HTMLInputElement | null;
  if (email) {
    const value = email.value.trim();
    if (value === '') {
      setFieldError(form, 'email', 'Enter your email address.');
      firstInvalid.push(email);
    } else if (email.validity.typeMismatch) {
      setFieldError(form, 'email', 'Enter a valid email address.');
      firstInvalid.push(email);
    }
  }

  const audience = field(form, 'audience') as HTMLSelectElement | null;
  if (audience) {
    if (!AUDIENCES.includes(audience.value as WaitlistAudience)) {
      setFieldError(
        form,
        'audience',
        formMode(form) === 'api'
          ? 'Choose API access.'
          : 'Choose API access, a contributor invite, or both.',
      );
      firstInvalid.push(audience);
    }
  }

  const consent = field(form, 'consent') as HTMLInputElement | null;
  if (consent && !consent.checked) {
    setFieldError(
      form,
      'consent',
      formMode(form) === 'api'
        ? 'Please agree to be contacted about API access.'
        : 'Please agree to be contacted about an invite.',
    );
    firstInvalid.push(consent);
  }

  return firstInvalid[0] ?? null;
}

async function handleSubmit(form: HTMLFormElement): Promise<void> {
  const invalid = validate(form);
  if (invalid) {
    invalid.focus();
    return;
  }

  const submit = form.querySelector<HTMLButtonElement>('[data-waitlist-submit]');
  const mode = formMode(form);
  const submitLabel =
    submit?.textContent ??
    (mode === 'api' ? 'Request API access' : 'Request an invite');
  const note = field(form, 'note') as HTMLTextAreaElement | null;
  const website = field(form, 'website') as HTMLInputElement | null;
  const audience = field(form, 'audience') as HTMLSelectElement | null;

  const payload: WaitlistPayload = {
    email: (field(form, 'email') as HTMLInputElement).value.trim(),
    audience: (mode === 'api' ? 'api' : (audience?.value ?? 'api')) as WaitlistAudience,
    source: window.location.pathname,
    consent: (field(form, 'consent') as HTMLInputElement).checked,
    website: website?.value ?? '',
  };

  const noteValue = note?.value.trim() ?? '';
  if (noteValue !== '') payload.note = noteValue;

  form.setAttribute('aria-busy', 'true');
  if (submit) {
    submit.disabled = true;
    submit.textContent = 'Sending…';
  }

  const result = await submitWaitlist(payload);
  if (!form.isConnected) return;

  form.removeAttribute('aria-busy');
  if (submit) {
    submit.disabled = false;
    submit.textContent = submitLabel;
  }

  if (result.ok) {
    const host = form.closest<HTMLElement>('[data-waitlist]');
    const success = host?.querySelector<HTMLElement>('[data-waitlist-success]');
    const title = success?.querySelector<HTMLElement>('[data-waitlist-success-title]');
    if (!success || !title) {
      showFormError(form, GENERIC_ERROR);
      return;
    }

    form.hidden = true;
    success.hidden = false;
    title.focus();
    return;
  }

  showFormError(form, result.message);
}

/**
 * Wire every `[data-waitlist-form]` under `root`. Safe to call more than once:
 * forms are marked once they have a submit handler.
 */
export function initWaitlistForms(root: ParentNode = document): void {
  root.querySelectorAll<HTMLFormElement>('[data-waitlist-form]').forEach((form) => {
    if (form.dataset.waitlistReady === 'true') return;
    form.dataset.waitlistReady = 'true';
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void handleSubmit(form);
    });
  });
}
