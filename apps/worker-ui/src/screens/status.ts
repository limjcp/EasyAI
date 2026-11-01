import { errorMessage } from '../api';
import type { Controller, StatusSnapshot } from '../controller';
import { element, formatUptime } from '../dom';
import { STATE_HINT, stateLabel } from '../statusText';

/**
 * Live status. Polling lives in the controller (2 s); this screen only renders
 * the snapshot. `jobsCompleted`/`tokensProduced` are labelled
 * "contributions (not credits)" exactly as the plan requires: they describe
 * work done, not any account balance.
 */

const WORKING_STATES = new Set([
  'IDLE',
  'RESERVED',
  'LOADING',
  'EXECUTING',
  'STARTING',
]);

export function mountStatus(controller: Controller): void {
  const state = element<HTMLElement>(document, '#status-state');
  const hint = element<HTMLElement>(document, '#status-hint');
  const job = element<HTMLElement>(document, '#status-job');
  const model = element<HTMLElement>(document, '#status-model');
  const uptime = element<HTMLElement>(document, '#status-uptime');
  const restarts = element<HTMLElement>(document, '#status-restarts');
  const jobs = element<HTMLElement>(document, '#status-jobs');
  const tokens = element<HTMLElement>(document, '#status-tokens');
  const errorLine = element<HTMLElement>(document, '#status-error');
  const start = element<HTMLButtonElement>(document, '#status-start');
  const pause = element<HTMLButtonElement>(document, '#status-pause');
  const resume = element<HTMLButtonElement>(document, '#status-resume');
  const stop = element<HTMLButtonElement>(document, '#status-stop');
  const revoke = element<HTMLButtonElement>(document, '#status-revoke');
  const revokeDialog = element<HTMLDialogElement>(document, '#revoke-dialog');
  const revokeConfirm = element<HTMLButtonElement>(document, '#revoke-confirm');

  const render = ({ status, control, error }: StatusSnapshot): void => {
    const stateValue = status?.state ?? 'DOWN';
    const policyOff = controller.policy !== null && !controller.policy.enabled;
    state.textContent = stateLabel(stateValue);
    state.dataset.state = stateValue;
    hint.textContent =
      policyOff && stateValue === 'DOWN'
        ? 'Contribution is turned off in Limits. Turn it on to start the worker.'
        : (STATE_HINT[stateValue] ?? '');

    job.textContent = status?.jobId ?? '—';
    model.textContent = status?.model ?? '—';
    uptime.textContent = formatUptime(status?.uptimeMs ?? 0);
    restarts.textContent = String(status?.restarts ?? control?.restarts ?? 0);
    jobs.textContent = (status?.jobsCompleted ?? 0).toLocaleString('en-US');
    tokens.textContent = (status?.tokensProduced ?? 0).toLocaleString('en-US');

    const lastError = error ?? status?.lastError ?? control?.lastError;
    errorLine.textContent = lastError ?? '';
    errorLine.hidden = lastError === undefined || lastError === null;

    start.hidden = !(stateValue === 'DOWN' || stateValue === 'ERROR') || policyOff;
    pause.hidden = !WORKING_STATES.has(stateValue);
    resume.hidden = stateValue !== 'PAUSED';
    stop.hidden = stateValue === 'DOWN';
    start.disabled = policyOff;
  };

  const run = (
    button: HTMLButtonElement,
    action: () => Promise<void>,
  ): void => {
    button.disabled = true;
    void (async () => {
      try {
        await action();
      } catch (error) {
        controller.notify(
          'error',
          `Could not update the worker: ${errorMessage(error)}`,
        );
        await controller.refreshStatus();
      } finally {
        button.disabled = false;
      }
    })();
  };

  start.addEventListener('click', () => {
    run(start, async () => {
      const started = await controller.startWithEnv();
      if (started) {
        controller.notify('success', 'The worker is starting.');
      }
    });
  });
  pause.addEventListener('click', () => {
    run(pause, () => controller.pause());
  });
  resume.addEventListener('click', () => {
    run(resume, () => controller.resume());
  });
  stop.addEventListener('click', () => {
    run(stop, () => controller.stop());
  });
  revoke.addEventListener('click', () => {
    revokeDialog.showModal();
  });
  revokeConfirm.addEventListener('click', () => {
    revokeDialog.close();
    run(revoke, () => controller.revoke());
  });

  controller.subscribe(render);
}
