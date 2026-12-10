import { relaunch } from '@tauri-apps/plugin-process';
import { check } from '@tauri-apps/plugin-updater';
import { api, errorMessage, type UpdatePrepareResult } from '../api';
import { APP_VERSION, type Controller } from '../controller';
import { element } from '../dom';

/**
 * In-app updater flow (Tauri updater + process plugins).
 *
 * The install order is fixed: check → user confirms → download → Rust
 * `prepareForUpdate()` (re-checks the worker and writes the resume marker) →
 * install → macOS relaunch only. Windows `install()` restarts the app from
 * inside the plugin and usually never returns, so "installing" is terminal
 * there and relaunch is never called.
 *
 * Everything user-visible is rendered with `textContent`: release notes come
 * from the update server and are never treated as markup.
 */

export type UpdatePhase =
  | 'idle'
  | 'available'
  | 'downloading'
  | 'installing'
  | 'error';

export interface UpdateViewState {
  phase: UpdatePhase;
  version?: string;
  notes?: string;
  percent?: number;
  message?: string;
  checking: boolean;
}

export type UpdateEvent =
  | { type: 'found'; version: string; notes?: string }
  | { type: 'none' }
  | { type: 'dismiss' }
  | { type: 'download'; percent: number }
  | { type: 'installing' }
  | { type: 'fail'; message: string; keepAvailable?: boolean }
  | { type: 'checking'; value: boolean };

/** The worker states the Rust install gate refuses (authoritative there). */
const BLOCKED_STATES = new Set(['RESERVED', 'LOADING', 'EXECUTING', 'STARTING']);

const UP_TO_DATE_MESSAGE = (version: string): string =>
  `You're up to date (${version}).`;

/**
 * UI affordance only: hides/disables the Update button while a job is in
 * flight. The Rust `prepareForUpdate` gate remains the authority.
 */
export function canInstall(state: string | undefined): boolean {
  return state === undefined || !BLOCKED_STATES.has(state);
}

function clampPercent(percent: number): number {
  if (!Number.isFinite(percent)) {
    return 0;
  }
  return Math.min(100, Math.max(0, percent));
}

export function reduceUpdate(
  state: UpdateViewState,
  event: UpdateEvent,
): UpdateViewState {
  switch (event.type) {
    case 'found':
      return {
        phase: 'available',
        version: event.version,
        notes: event.notes,
        percent: undefined,
        message: undefined,
        checking: false,
      };
    case 'none':
      return { phase: 'idle', checking: false };
    case 'dismiss':
      return { phase: 'idle', checking: false };
    case 'download':
      return {
        ...state,
        phase: 'downloading',
        percent: clampPercent(event.percent),
        message: undefined,
      };
    case 'installing':
      return {
        ...state,
        phase: 'installing',
        percent: 100,
        message: undefined,
        checking: false,
      };
    case 'fail':
      if (event.keepAvailable === true) {
        return {
          ...state,
          phase: 'available',
          percent: undefined,
          message: event.message,
          checking: false,
        };
      }
      return {
        ...state,
        phase: 'error',
        message: event.message,
        checking: false,
      };
    case 'checking':
      return { ...state, checking: event.value };
    default:
      return state;
  }
}

/**
 * Auto-resume is allowed only when the Rust marker was set (a worker was
 * running before the install) and the saved policy still enables work.
 */
export function shouldAutoResume(
  marker: boolean,
  policyEnabled: boolean | null | undefined,
): boolean {
  return marker && policyEnabled === true;
}

/** macOS targets are `darwin-*`; user agents say Macintosh / Mac OS X. */
export function isMacPlatform(target: string): boolean {
  return /darwin|macintosh|mac os x/i.test(target);
}

export type UpdateProgressEvent =
  | { event: 'Started'; data: { contentLength?: number } }
  | { event: 'Progress'; data: { chunkLength: number } }
  | { event: 'Finished' };

/** The subset of the plugin `Update` the flow uses (keeps tests DOM-free). */
export interface UpdateLike {
  version: string;
  body?: string;
  download(onEvent?: (progress: UpdateProgressEvent) => void): Promise<void>;
  install(options?: { restartAfterInstall?: boolean }): Promise<void>;
  close?(): Promise<void>;
}

export interface UpdateFlowHooks {
  prepareForUpdate(): Promise<UpdatePrepareResult>;
  /**
   * Best-effort restart of a worker stopped for an install that then failed
   * (or a prepare that could not stop it cleanly). Resolves true when the
   * worker is running again (or never stopped); false leaves the durable
   * resume marker for the next launch.
   */
  resumeAfterFailedInstall?(wasRunning: boolean): Promise<boolean>;
  relaunch(): Promise<void>;
  /** True on macOS: only then does the flow relaunch after install. */
  mac: boolean;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Runs the confirmed update flow. Kept separate from the DOM so ordering and
 * platform behaviour are covered by plain tests.
 */
export async function runUpdateFlow(
  update: UpdateLike,
  dispatch: (event: UpdateEvent) => void,
  hooks: UpdateFlowHooks,
): Promise<void> {
  let totalBytes = 0;
  let downloadedBytes = 0;

  dispatch({ type: 'download', percent: 0 });
  try {
    await update.download((progress) => {
      if (progress.event === 'Started') {
        totalBytes = progress.data.contentLength ?? 0;
        dispatch({ type: 'download', percent: 0 });
      } else if (progress.event === 'Progress') {
        downloadedBytes += progress.data.chunkLength;
        dispatch({
          type: 'download',
          percent: totalBytes > 0 ? (downloadedBytes / totalBytes) * 100 : 0,
        });
      } else {
        dispatch({ type: 'download', percent: 100 });
      }
    });
    dispatch({ type: 'download', percent: 100 });
  } catch (error) {
    dispatch({ type: 'fail', message: errorMessage(error) });
    return;
  }

  // A failed install must not strand the worker that prepare stopped: the
  // recovery hook restarts it now, or the durable marker resumes it on the
  // next launch. A throwing/absent hook counts as "not resumed".
  const attemptResume = async (wasRunning: boolean): Promise<boolean> => {
    if (!wasRunning || hooks.resumeAfterFailedInstall === undefined) {
      return false;
    }
    try {
      return await hooks.resumeAfterFailedInstall(wasRunning);
    } catch {
      return false;
    }
  };

  // Never install without this authoritative re-check: a job may have
  // started while the download ran. UPDATE_BUSY returns to "available".
  let wasRunning = false;
  try {
    wasRunning = (await hooks.prepareForUpdate()).wasRunning;
  } catch (error) {
    if (errorCode(error) === 'UPDATE_BUSY') {
      dispatch({
        type: 'fail',
        message: errorMessage(error),
        keepAvailable: true,
      });
    } else if (errorCode(error) === 'UPDATE_STOP_FAILED') {
      // The marker is already durable; best-effort restart the worker (it
      // may still be running) before reporting the failure.
      await attemptResume(true);
      dispatch({ type: 'fail', message: errorMessage(error) });
    } else {
      dispatch({ type: 'fail', message: errorMessage(error) });
    }
    return;
  }

  dispatch({ type: 'installing' });
  try {
    await update.install();
  } catch (error) {
    const message = errorMessage(error);
    if (!wasRunning) {
      dispatch({ type: 'fail', message });
    } else {
      const resumed = await attemptResume(wasRunning);
      dispatch({
        type: 'fail',
        message:
          message +
          (resumed
            ? ' The worker was restarted.'
            : ' The worker was stopped for this update and will resume on next launch if policy allows.'),
      });
    }
    return;
  }

  // Windows install() restarts the app itself (and normally never resolves).
  // A resolved Windows install is still terminal: no relaunch call.
  if (!hooks.mac) {
    return;
  }

  try {
    await hooks.relaunch();
  } catch (error) {
    dispatch({
      type: 'fail',
      message: `The update was installed, but KONX Worker could not restart: ${errorMessage(error)}`,
    });
  }
}

let startupCheck: (() => void) | null = null;

/**
 * Wires the update banner + Status-panel manual check. Call once at boot;
 * then call {@link startupUpdateCheck} after the first `refreshStatus()`.
 */
export function mountUpdate(controller: Controller): void {
  const banner = element<HTMLElement>(document, '#update-banner');
  const versionLine = element<HTMLElement>(document, '#update-version');
  const notesLine = element<HTMLElement>(document, '#update-notes');
  const progress = element<HTMLProgressElement>(document, '#update-progress');
  const messageLine = element<HTMLElement>(document, '#update-message');
  const nowButton = element<HTMLButtonElement>(document, '#update-now');
  const laterButton = element<HTMLButtonElement>(document, '#update-later');
  const checkButton = element<HTMLButtonElement>(document, '#update-check');
  const checkStatus = element<HTMLElement>(document, '#update-check-status');

  let state: UpdateViewState = { phase: 'idle', checking: false };
  let pending: UpdateLike | null = null;
  let running = false;
  let blockedByWorker = false;
  let latestWorkerState: string | undefined = undefined;

  const render = (): void => {
    const phase = state.phase;
    const version = state.version ?? '';

    banner.hidden = phase === 'idle';
    if (phase === 'downloading') {
      versionLine.textContent = `Downloading KONX Worker ${version}…`;
    } else if (phase === 'installing') {
      versionLine.textContent = `Installing KONX Worker ${version} — the app will restart.`;
    } else if (phase === 'error') {
      versionLine.textContent =
        version.length > 0
          ? `KONX Worker ${version} update failed.`
          : 'The update failed.';
    } else {
      versionLine.textContent =
        version.length > 0 ? `KONX Worker ${version} is available` : '';
    }

    const notes = state.notes ?? '';
    notesLine.textContent = notes;
    notesLine.hidden = notes.length === 0;

    progress.hidden = phase !== 'downloading' && phase !== 'installing';
    progress.value = phase === 'installing' ? 100 : (state.percent ?? 0);

    const message = state.message ?? '';
    messageLine.textContent = message;
    messageLine.hidden = message.length === 0;
    messageLine.dataset.kind = phase === 'available' ? 'warning' : 'error';

    const midFlow = phase === 'downloading' || phase === 'installing';
    nowButton.hidden = midFlow || phase === 'idle';
    nowButton.textContent = phase === 'error' ? 'Try again' : 'Update now';
    nowButton.disabled = state.checking || running || blockedByWorker;
    nowButton.title = blockedByWorker
      ? 'Finish the current job before updating.'
      : '';

    laterButton.hidden = midFlow || phase === 'idle';
    laterButton.disabled = state.checking || running;

    checkButton.disabled =
      state.checking || running || phase === 'downloading' || phase === 'installing';
  };

  const dispatch = (event: UpdateEvent): void => {
    state = reduceUpdate(state, event);
    render();
  };

  const releasePending = (): void => {
    const current = pending;
    pending = null;
    if (current?.close !== undefined) {
      void current.close().catch(() => undefined);
    }
  };

  const checkForUpdates = async (silent: boolean): Promise<void> => {
    if (
      state.checking ||
      running ||
      state.phase === 'downloading' ||
      state.phase === 'installing'
    ) {
      return;
    }
    dispatch({ type: 'checking', value: true });
    if (!silent) {
      checkStatus.textContent = 'Checking for updates…';
    }
    try {
      const update = await check();
      if (update === null) {
        releasePending();
        dispatch({ type: 'none' });
        if (!silent) {
          checkStatus.textContent = UP_TO_DATE_MESSAGE(APP_VERSION);
        }
        return;
      }
      releasePending();
      pending = update;
      dispatch({ type: 'found', version: update.version, notes: update.body });
      if (!silent) {
        checkStatus.textContent = `KONX Worker ${update.version} is available.`;
      }
    } catch (error) {
      // A failed startup check stays silent; a manual check reports it here.
      if (!silent) {
        checkStatus.textContent = `The update check failed: ${errorMessage(error)}`;
      }
    } finally {
      if (state.checking) {
        dispatch({ type: 'checking', value: false });
      }
    }
  };

  nowButton.addEventListener('click', () => {
    const update = pending;
    if (update === null || running || state.checking) {
      return;
    }
    running = true;
    render();
    void runUpdateFlow(update, dispatch, {
      prepareForUpdate: () => api.prepareForUpdate(),
      // A failed install (or a stop that never completed) must not strand a
      // worker that was running: restart it from the saved policy when
      // allowed, consume the resume marker only once it is running again,
      // and otherwise leave the marker for the next launch's auto-resume.
      resumeAfterFailedInstall: async (wasRunning) => {
        if (!wasRunning) {
          return true;
        }
        await controller.refreshStatus();
        if (latestWorkerState !== undefined && latestWorkerState !== 'DOWN') {
          return true; // still running: nothing to restart, marker untouched
        }
        if (controller.policy?.enabled !== true) {
          await api.takeUpdateResumeMarker().catch(() => undefined);
          return false;
        }
        const started = await controller.startWithEnv();
        if (!started) {
          return false; // gate refused: leave the marker for the next launch
        }
        await controller.refreshStatus();
        await api.takeUpdateResumeMarker().catch(() => undefined);
        return true;
      },
      relaunch,
      mac: isMacPlatform(navigator.userAgent),
    })
      .catch((error: unknown) => {
        dispatch({ type: 'fail', message: errorMessage(error) });
      })
      .finally(() => {
        running = false;
        render();
      });
  });

  laterButton.addEventListener('click', () => {
    if (running) {
      return;
    }
    dispatch({ type: 'dismiss' });
    releasePending();
    checkStatus.textContent = '';
  });

  checkButton.addEventListener('click', () => {
    void checkForUpdates(false);
  });

  render();

  controller.subscribe((snapshot) => {
    latestWorkerState = snapshot.status?.state;
    const nextBlocked = !canInstall(snapshot.status?.state);
    if (nextBlocked !== blockedByWorker) {
      blockedByWorker = nextBlocked;
      render();
    }
  });

  startupCheck = () => {
    void checkForUpdates(true);
  };
}

/** Fire-and-forget startup check, called after the first status refresh. */
export function startupUpdateCheck(): void {
  const run = startupCheck;
  startupCheck = null;
  if (run !== null) {
    run();
  }
}
