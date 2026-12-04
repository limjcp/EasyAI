import { api, errorMessage, type SetupStatus } from '../api';
import type { Controller } from '../controller';
import { element } from '../dom';

/**
 * First-run setup. The Rust core owns the download/install/pull work and
 * exposes a small status snapshot; this screen only starts it and renders
 * progress. The pinned Ollama package is verified against its SHA-256 before
 * it is installed.
 */
export function mountSetup(controller: Controller): void {
  const stateLine = element<HTMLElement>(document, '#setup-state');
  const message = element<HTMLElement>(document, '#setup-message');
  const errorLine = element<HTMLElement>(document, '#setup-error');
  const progress = element<HTMLProgressElement>(document, '#setup-progress');
  const progressText = element<HTMLElement>(document, '#setup-progress-text');
  const engine = element<HTMLElement>(document, '#setup-engine');
  const model = element<HTMLElement>(document, '#setup-model');
  const pathLine = element<HTMLElement>(document, '#setup-path');
  const start = element<HTMLButtonElement>(document, '#setup-start');
  const cancel = element<HTMLButtonElement>(document, '#setup-cancel');
  const refresh = element<HTMLButtonElement>(document, '#setup-refresh');
  const continueButton = element<HTMLButtonElement>(
    document,
    '#setup-continue',
  );

  let timer: number | undefined;
  let lastReady = false;

  const formatBytes = (bytes: number): string => {
    if (!Number.isFinite(bytes) || bytes <= 0) {
      return '0 MB';
    }
    const mb = bytes / (1024 * 1024);
    return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${Math.round(mb)} MB`;
  };

  const stopPolling = (): void => {
    window.clearTimeout(timer);
    timer = undefined;
  };

  const render = (status: SetupStatus): void => {
    const failed = status.phase === 'error' || status.error !== null;
    const ready = status.ready && !status.running;
    stateLine.dataset.state = ready
      ? 'IDLE'
      : failed
        ? 'ERROR'
        : status.running
          ? 'EXECUTING'
          : 'DOWN';
    stateLine.textContent = ready
      ? 'Ready for work'
      : failed
        ? 'Setup failed'
        : status.running
          ? 'Setting up…'
          : 'Setup required';
    message.textContent = status.message;
    errorLine.hidden = status.error === null;
    errorLine.textContent = status.error ?? '';

    engine.textContent = status.ollamaInstalled
      ? status.ollamaRunning
        ? 'Installed and running'
        : 'Installed, not running'
      : 'Not installed';
    model.textContent = status.modelInstalled
      ? 'Downloaded'
      : status.ollamaRunning
        ? 'Not downloaded'
        : 'Waiting for Ollama';
    pathLine.textContent = status.ollamaPath ?? '';
    pathLine.hidden = status.ollamaPath === null;

    const total = status.totalBytes ?? 0;
    const downloaded = status.downloadedBytes ?? 0;
    if (total > 0) {
      progress.hidden = false;
      progress.max = total;
      progress.value = Math.min(downloaded, total);
      progressText.textContent = `${formatBytes(downloaded)} of ${formatBytes(total)}`;
    } else if (status.running) {
      progress.hidden = false;
      progress.removeAttribute('value');
      progressText.textContent = 'Starting…';
    } else {
      progress.hidden = true;
      progressText.textContent = '';
    }

    start.hidden = status.running || ready;
    cancel.hidden = !status.running;
    refresh.disabled = status.running;
    continueButton.hidden = !ready;

    if (ready && !lastReady) {
      controller.notify(
        'success',
        'Setup complete. Continue to enrollment to join the KONX network.',
      );
    }
    lastReady = ready;

    stopPolling();
    if (status.running) {
      timer = window.setTimeout(() => {
        void poll();
      }, 1_000);
    }
  };

  const poll = async (): Promise<void> => {
    try {
      render(await api.workerSetupStatus());
    } catch (error) {
      errorLine.hidden = false;
      errorLine.textContent = `Could not read setup progress: ${errorMessage(error)}`;
    }
  };

  const check = async (): Promise<void> => {
    refresh.disabled = true;
    try {
      render(await api.checkWorkerSetup());
    } catch (error) {
      errorLine.hidden = false;
      errorLine.textContent = `Could not check this computer: ${errorMessage(error)}`;
    } finally {
      refresh.disabled = false;
    }
  };

  start.addEventListener('click', () => {
    start.disabled = true;
    errorLine.hidden = true;
    void (async () => {
      try {
        await api.startWorkerSetup();
        await poll();
      } catch (error) {
        errorLine.hidden = false;
        errorLine.textContent = errorMessage(error);
      } finally {
        start.disabled = false;
      }
    })();
  });

  cancel.addEventListener('click', () => {
    void api.cancelWorkerSetup().catch((error: unknown) => {
      errorLine.hidden = false;
      errorLine.textContent = errorMessage(error);
    });
  });

  refresh.addEventListener('click', () => {
    void check();
  });

  continueButton.addEventListener('click', () => {
    element<HTMLButtonElement>(document, '#tab-enroll').click();
  });

  void check();
}
