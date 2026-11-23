import { api, errorMessage } from '../api';
import type { Controller } from '../controller';
import { element } from '../dom';
import { DEFAULT_POLICY, isValidControlPlaneUrl } from '../policy';

/**
 * Enrollment: paste a one-time operator token, spawn the worker with
 * `ENROLL_TOKEN`, then discard it. The token is never written to policy.json,
 * never put in localStorage, and cleared from the form after the attempt.
 */
export function mountEnroll(controller: Controller): void {
  const form = element<HTMLFormElement>(document, '#enroll-form');
  const tokenInput = element<HTMLInputElement>(document, '#enroll-token');
  const tokenField = element<HTMLElement>(document, '#enroll-token-field');
  const restoreInput = element<HTMLInputElement>(document, '#enroll-restore');
  const recoveryField = element<HTMLElement>(document, '#enroll-recovery-field');
  const recoveryInput = element<HTMLInputElement>(
    document,
    '#enroll-recovery-code',
  );
  const urlInput = element<HTMLInputElement>(document, '#control-plane-url');
  const submit = element<HTMLButtonElement>(document, '#enroll-submit');
  const result = element<HTMLParagraphElement>(document, '#enroll-result');
  const already = element<HTMLParagraphElement>(document, '#enroll-existing');

  urlInput.value = controller.controlPlaneUrl;

  const syncMode = (): void => {
    const restoring = restoreInput.checked;
    tokenField.hidden = restoring;
    recoveryField.hidden = !restoring;
    submit.textContent = restoring ? 'Restore this wallet' : 'Enroll this computer';
  };
  restoreInput.addEventListener('change', syncMode);
  syncMode();

  const renderExisting = (): void => {
    const saved = controller.policy !== null;
    already.hidden = !saved;
    already.textContent = saved
      ? 'This computer already has saved limits. Enrolling again links it as a new device; the previous device entry stays until you choose Revoke in the app.'
      : '';
  };

  controller.subscribe(() => {
    renderExisting();
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const restoring = restoreInput.checked;
    const token = tokenInput.value.trim();
    const recoveryCode = recoveryInput.value.trim();
    if (!restoring && token.length === 0) {
      result.textContent = 'Paste the enrollment token from the KONX download page first.';
      tokenInput.focus();
      return;
    }
    if (restoring && recoveryCode.length === 0) {
      result.textContent =
        'Paste the wallet recovery code shown on the KONX credits screen.';
      recoveryInput.focus();
      return;
    }
    if (!isValidControlPlaneUrl(urlInput.value)) {
      result.textContent =
        'Enter the full address of your KONX server, for example https://konx.ai.';
      urlInput.focus();
      return;
    }
    controller.setControlPlaneUrl(urlInput.value);
    submit.disabled = true;
    submit.textContent = restoring ? 'Restoring…' : 'Enrolling…';
    result.textContent = restoring
      ? 'Restoring this wallet…'
      : 'Enrolling this computer…';

    void (async () => {
      try {
        const setup = await api.checkWorkerSetup();
        if (!setup.ready) {
          result.textContent =
            'Finish the Setup tab first so Ollama and the LFM3 model are ready, then try again.';
          element<HTMLButtonElement>(document, '#tab-setup').click();
          return;
        }
        if (controller.policy === null) {
          // First enrollment: save the one-click setup defaults so the sidecar
          // advertises the Ollama model and contribution is enabled.
          await controller.savePolicy({ ...DEFAULT_POLICY, enabled: true });
        } else if (!controller.policy.enabled) {
          result.textContent =
            'Contribution is turned off in Limits. Turn it on there, then try again.';
          return;
        }
        const started = await controller.startWithEnv(
          restoring ? { RECOVERY_CODE: recoveryCode } : { ENROLL_TOKEN: token },
        );
        if (started) {
          result.textContent = restoring
            ? 'The worker is starting. Your existing wallet will appear on the Credits tab after the first sync.'
            : 'The worker is starting. Status shows "Ready for work" when the token is accepted. If it shows Error, open Diagnostics to see why, then paste a fresh token.';
          controller.notify(
            'success',
            restoring ? 'Wallet recovery started.' : 'Enrollment started.',
          );
        } else {
          result.textContent = restoring
            ? 'The worker did not start, so the recovery code was not used. Fix the message above, then try again.'
            : 'The worker did not start, so the token was not used. Fix the message above, then paste a fresh token.';
        }
      } catch (error) {
        result.textContent = restoring
          ? `Wallet recovery failed: ${errorMessage(error)}`
          : `Enrollment failed: ${errorMessage(error)}`;
        controller.notify(
          'error',
          restoring
            ? 'Wallet recovery failed. Read the message on the Enroll screen.'
            : 'Enrollment failed. Read the message on the Enroll screen.',
        );
      } finally {
        // Credentials: do not leave them in the DOM even on failure.
        tokenInput.value = '';
        recoveryInput.value = '';
        submit.disabled = false;
        syncMode();
      }
    })();
  });
}
