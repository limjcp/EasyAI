import { errorMessage } from '../api';
import type { Controller } from '../controller';
import { element, elements } from '../dom';
import {
  BACKENDS,
  DEFAULT_POLICY,
  bytesToGib,
  formatBytes,
  gibToBytes,
  validatePolicy,
  type BackendKind,
  type Policy,
} from '../policy';

/**
 * Contribution limits. Saving always writes `policy.json` through the core
 * command (atomic replace); then the controller stops or restarts the worker so
 * the live process matches what the operator sees. A disabled policy never
 * spawns — that is the Rust spawn gate's job, not the worker's.
 */
export function mountLimits(controller: Controller): void {
  const form = element<HTMLFormElement>(document, '#policy-form');
  const firstRun = element<HTMLParagraphElement>(document, '#policy-first-run');
  const enabled = element<HTMLInputElement>(document, '#policy-enabled');
  const backend = element<HTMLSelectElement>(document, '#policy-backend');
  const ollamaModel = element<HTMLInputElement>(document, '#policy-ollama-model');
  const ollamaHost = element<HTMLInputElement>(document, '#policy-ollama-host');
  const vram = element<HTMLInputElement>(document, '#policy-vram');
  const quota = element<HTMLInputElement>(document, '#policy-quota');
  const quotaHint = element<HTMLParagraphElement>(document, '#policy-quota-hint');
  const idle = element<HTMLInputElement>(document, '#policy-idle');
  const activeEnabled = element<HTMLInputElement>(
    document,
    '#policy-active-enabled',
  );
  const activeFields = element<HTMLFieldSetElement>(
    document,
    '#policy-active-fields',
  );
  const activeStart = element<HTMLInputElement>(document, '#policy-active-start');
  const activeEnd = element<HTMLInputElement>(document, '#policy-active-end');
  const dayBoxes = elements<HTMLInputElement>(document, '.policy-day');
  const autostart = element<HTMLInputElement>(document, '#policy-autostart');
  // Stored-only preference: OS-level login registration arrives with the
  // signed installer (Slice E), so the control stays disabled but the saved
  // value is still shown and persisted.
  autostart.disabled = true;
  const save = element<HTMLButtonElement>(document, '#policy-save');
  const saveNote = element<HTMLParagraphElement>(document, '#policy-save-note');
  const errorLine = element<HTMLParagraphElement>(document, '#policy-error');

  for (const option of BACKENDS) {
    if (!Array.from(backend.options).some((entry) => entry.value === option)) {
      const node = document.createElement('option');
      node.value = option;
      node.textContent = option;
      backend.append(node);
    }
  }

  function syncBackendFields(): void {
    const selected = backend.value;
    for (const node of elements<HTMLElement>(document, '[data-backend]')) {
      node.hidden = node.dataset.backend !== selected;
    }
  }

  function syncQuotaHint(): void {
    const gib = Number(quota.value);
    quotaHint.textContent =
      Number.isFinite(gib) && gib > 0
        ? `Saved as ${formatBytes(gibToBytes(gib))}.`
        : '0 blocks model downloads.';
  }

  function syncActiveHours(): void {
    activeFields.hidden = !activeEnabled.checked;
    activeFields.disabled = !activeEnabled.checked;
  }

  function populate(policy: Policy): void {
    enabled.checked = policy.enabled;
    backend.value = policy.backend;
    ollamaModel.value = policy.ollamaModel ?? '';
    ollamaHost.value = policy.ollamaHost ?? '';
    vram.value = String(policy.vramBudgetMiB);
    quota.value = String(bytesToGib(policy.modelStorageQuotaBytes));
    idle.value = String(policy.idleOnlyMinutes);
    const hours = policy.activeHours;
    activeEnabled.checked = hours !== undefined;
    activeStart.value = hours?.start ?? '22:00';
    activeEnd.value = hours?.end ?? '06:00';
    for (const box of dayBoxes) {
      box.checked = hours?.days?.includes(Number(box.value)) ?? false;
    }
    autostart.checked = policy.autostart;
    firstRun.hidden = controller.policy !== null;
    syncBackendFields();
    syncQuotaHint();
    syncActiveHours();
    errorLine.hidden = true;
  }

  function readDraft(): Policy {
    const checkedDays = dayBoxes
      .filter((box) => box.checked)
      .map((box) => Number(box.value))
      .sort((left, right) => left - right);
    const quotaGib = Number(quota.value === '' ? 0 : quota.value);
    return {
      enabled: enabled.checked,
      backend: backend.value as BackendKind,
      ...(ollamaModel.value.trim().length === 0
        ? {}
        : { ollamaModel: ollamaModel.value.trim() }),
      ...(ollamaHost.value.trim().length === 0
        ? {}
        : { ollamaHost: ollamaHost.value.trim() }),
      vramBudgetMiB: Number(vram.value === '' ? 0 : vram.value),
      // A negative value stays negative so `validatePolicy` can explain it;
      // `gibToBytes` would otherwise clamp it to 0 and hide the mistake.
      modelStorageQuotaBytes:
        Number.isFinite(quotaGib) && quotaGib >= 0 ? gibToBytes(quotaGib) : -1,
      idleOnlyMinutes: Number(idle.value === '' ? 0 : idle.value),
      ...(activeEnabled.checked
        ? {
            activeHours: {
              start: activeStart.value,
              end: activeEnd.value,
              ...(checkedDays.length === 0 ? {} : { days: checkedDays }),
            },
          }
        : {}),
      autostart: autostart.checked,
    };
  }

  backend.addEventListener('change', syncBackendFields);
  quota.addEventListener('input', syncQuotaHint);
  activeEnabled.addEventListener('change', syncActiveHours);

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const draft = readDraft();
    const problem = validatePolicy(draft);
    if (problem !== null) {
      errorLine.textContent = problem;
      errorLine.hidden = false;
      return;
    }

    save.disabled = true;
    save.textContent = 'Saving…';
    saveNote.textContent = '';
    errorLine.hidden = true;

    void (async () => {
      try {
        const result = await controller.applyPolicy(draft);
        populate(draft);
        saveNote.textContent =
          result === 'started'
            ? 'Saved. The worker now follows these limits.'
            : result === 'stopped'
              ? 'Saved. Contribution is off.'
              : 'Saved. The worker was not started — see the message above.';
      } catch (error) {
        errorLine.textContent = errorMessage(error);
        errorLine.hidden = false;
        controller.notify('error', 'Could not save or apply your limits.');
      } finally {
        save.disabled = false;
        save.textContent = 'Save limits';
      }
    })();
  });

  populate(controller.policy ?? DEFAULT_POLICY);
}
