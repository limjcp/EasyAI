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
  const urlInput = element<HTMLInputElement>(document, '#control-plane-url');
  const submit = element<HTMLButtonElement>(document, '#enroll-submit');
  const result = element<HTMLParagraphElement>(document, '#enroll-result');
  const already = element<HTMLParagraphElement>(document, '#enroll-existing');

  urlInput.value = controller.controlPlaneUrl;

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
    const token = tokenInput.value.trim();
    if (token.length === 0) {
      result.textContent = 'Paste the enrollment token from the EasyAI download page first.';
      tokenInput.focus();
      return;
    }
    if (!isValidControlPlaneUrl(urlInput.value)) {
      result.textContent =
        'Enter the full address of your EasyAI server, for example https://easyai.easyportal.live.';
      urlInput.focus();
      return;
    }
    controller.setControlPlaneUrl(urlInput.value);
    submit.disabled = true;
    submit.textContent = 'Enrolling…';
    result.textContent = 'Enrolling this computer…';

    void (async () => {
      try {
        const setup = await api.checkWorkerSetup();
        if (!setup.ready) {
          result.textContent =
            'Finish the Setup tab first so Ollama and the LFM3 model are ready, then use a fresh token.';
          element<HTMLButtonElement>(document, '#tab-setup').click();
          return;
        }
        if (controller.policy === null) {
          // First enrollment: save the one-click setup defaults so the sidecar
          // advertises the Ollama model and contribution is enabled.
          await controller.savePolicy({ ...DEFAULT_POLICY, enabled: true });
        } else if (!controller.policy.enabled) {
          result.textContent =
            'Contribution is turned off in Limits. Turn it on there, then enroll with a fresh token.';
          return;
        }
        const started = await controller.startWithEnv({ ENROLL_TOKEN: token });
        if (started) {
          result.textContent =
            'The worker is starting. Status shows "Ready for work" when the token is accepted. If it shows Error, open Diagnostics to see why, then paste a fresh token.';
          controller.notify('success', 'Enrollment started.');
        } else {
          result.textContent =
            'The worker did not start, so the token was not used. Fix the message above, then paste a fresh token.';
        }
      } catch (error) {
        result.textContent = `Enrollment failed: ${errorMessage(error)}`;
        controller.notify(
          'error',
          'Enrollment failed. Read the message on the Enroll screen.',
        );
      } finally {
        // Single-use credential: do not leave it in the DOM even on failure.
        tokenInput.value = '';
        submit.disabled = false;
        submit.textContent = 'Enroll this computer';
      }
    })();
  });
}
