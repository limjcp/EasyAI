import { api, errorMessage } from '../api';
import type { Controller } from '../controller';
import { element } from '../dom';
import { DEFAULT_POLICY, isValidControlPlaneUrl } from '../policy';

/**
 * Enrollment: spawn the worker with `ENROLL_TOKEN`, or restore an existing
 * wallet with `RECOVERY_CODE`, then discard the credential.
 *
 * A token can be pasted by an operator, or generated here through
 * `api.requestEnrollToken` from the native core. A generated token is held
 * only in a local variable for the one enroll spawn: it is never put in the
 * token input, written to the saved limits or browser storage, or logged,
 * and each path clears it in `finally`. It is requested only after Setup
 * reports ready and the saved limits allow contribution, so a one-time token is
 * never minted for an enrollment that cannot start.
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
  const generate = element<HTMLButtonElement>(document, '#enroll-generate');
  const result = element<HTMLParagraphElement>(document, '#enroll-result');
  const already = element<HTMLParagraphElement>(document, '#enroll-existing');

  urlInput.value = controller.controlPlaneUrl;

  const syncMode = (): void => {
    const restoring = restoreInput.checked;
    tokenField.hidden = restoring;
    recoveryField.hidden = !restoring;
    generate.hidden = restoring;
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

  let busy = false;

  const restoreButtons = (): void => {
    busy = false;
    submit.disabled = false;
    generate.disabled = false;
    generate.textContent = 'Generate token & enroll';
    syncMode();
  };

  const setBusy = (active: 'submit' | 'generate', restoring: boolean): void => {
    busy = true;
    submit.disabled = true;
    generate.disabled = true;
    submit.textContent = restoring ? 'Restoring…' : 'Enrolling…';
    if (active === 'generate') {
      generate.textContent = 'Generating…';
    }
  };

  /**
   * The checks that must pass before any token is used or minted: Setup is
   * ready, and contribution is allowed. Returns false after showing the
   * reason (and, for Setup, opening that tab); failures throw to the caller.
   */
  const prepareEnrollment = async (): Promise<boolean> => {
    const setup = await api.checkWorkerSetup();
    if (!setup.ready) {
      result.textContent =
        'Finish the Setup tab first so Ollama and the LFM3 model are ready, then try again.';
      element<HTMLButtonElement>(document, '#tab-setup').click();
      return false;
    }
    if (controller.policy === null) {
      // First enrollment: save the one-click setup defaults so the sidecar
      // advertises the Ollama model and contribution is enabled.
      await controller.savePolicy({ ...DEFAULT_POLICY, enabled: true });
    } else if (!controller.policy.enabled) {
      result.textContent =
        'Contribution is turned off in Limits. Turn it on there, then try again.';
      return false;
    }
    return true;
  };

  /** Starts the worker with credentials that passed `prepareEnrollment`. */
  const startEnrollment = async (
    env: Record<string, string>,
    restoring: boolean,
  ): Promise<void> => {
    const started = await controller.startWithEnv(env);
    if (started) {
      result.textContent = restoring
        ? 'The worker is starting. Your existing wallet will appear on the Credits tab after the first sync.'
        : 'The worker is starting. Status shows "Ready for work" when the token is accepted. If it shows Error, open Diagnostics to see why, then choose Generate token & enroll again.';
      controller.notify(
        'success',
        restoring ? 'Wallet recovery started.' : 'Enrollment started.',
      );
    } else {
      result.textContent = restoring
        ? 'The worker did not start, so the recovery code was not used. Fix the message above, then try again.'
        : 'The worker did not start, so the token was not used. Fix the message above, then choose Generate token & enroll again.';
    }
  };

  /** Starts the worker with a token that has passed `prepareEnrollment`. */
  const enrollWithToken = async (token: string): Promise<void> => {
    result.textContent = 'Enrolling this computer…';
    try {
      await startEnrollment({ ENROLL_TOKEN: token }, false);
    } finally {
      // Single-use credential: clear the local copy and the form field.
      token = '';
      tokenInput.value = '';
    }
  };

  const showFailure = (error: unknown, restoring: boolean): void => {
    result.textContent = restoring
      ? `Wallet recovery failed: ${errorMessage(error)}`
      : `Enrollment failed: ${errorMessage(error)}`;
    controller.notify(
      'error',
      restoring
        ? 'Wallet recovery failed. Read the message on the Enroll screen.'
        : 'Enrollment failed. Read the message on the Enroll screen.',
    );
  };

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (busy) {
      return;
    }
    const restoring = restoreInput.checked;
    let token = tokenInput.value.trim();
    const recoveryCode = recoveryInput.value.trim();
    if (restoring) {
      if (recoveryCode.length === 0) {
        result.textContent =
          'Paste the wallet recovery code shown on the KONX credits screen.';
        recoveryInput.focus();
        return;
      }
    } else if (token.length === 0) {
      result.textContent =
        'Paste a token, or choose Generate token & enroll to get one here.';
      tokenInput.focus();
      return;
    }
    if (!isValidControlPlaneUrl(urlInput.value)) {
      result.textContent =
        'Enter the full address of your KONX server, for example https://konx.ai.';
      urlInput.focus();
      return;
    }
    controller.setControlPlaneUrl(urlInput.value);
    setBusy('submit', restoring);
    result.textContent = restoring
      ? 'Restoring this wallet…'
      : 'Enrolling this computer…';

    void (async () => {
      try {
        if (!(await prepareEnrollment())) {
          return;
        }
        if (restoring) {
          await startEnrollment({ RECOVERY_CODE: recoveryCode }, true);
        } else {
          await enrollWithToken(token);
        }
      } catch (error) {
        showFailure(error, restoring);
      } finally {
        // Credentials: do not leave them in the DOM even on failure.
        token = '';
        tokenInput.value = '';
        recoveryInput.value = '';
        restoreButtons();
      }
    })();
  });

  generate.addEventListener('click', () => {
    if (busy || restoreInput.checked) {
      return;
    }
    if (!isValidControlPlaneUrl(urlInput.value)) {
      result.textContent =
        'Enter the full address of your KONX server, for example https://konx.ai.';
      urlInput.focus();
      return;
    }
    controller.setControlPlaneUrl(urlInput.value);
    setBusy('generate', false);
    result.textContent = 'Generating a token and enrolling this computer…';

    // Local variable only: never shown in the token input, saved, or logged.
    let generatedToken = '';
    void (async () => {
      try {
        // Mint only when ready to enroll: Setup and the saved limits are
        // checked first, and a token is requested only after they pass.
        if (!(await prepareEnrollment())) {
          return;
        }
        generatedToken = await api.requestEnrollToken(
          controller.controlPlaneUrl,
        );
        await enrollWithToken(generatedToken);
      } catch (error) {
        showFailure(error, false);
      } finally {
        generatedToken = '';
        restoreButtons();
      }
    })();
  });
}
