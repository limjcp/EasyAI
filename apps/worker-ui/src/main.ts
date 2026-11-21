import './styles.css';
import { api, errorMessage } from './api';
import {
  CONTROL_PLANE_STORAGE_KEY,
  WorkerController,
  type NoticeKind,
} from './controller';
import { element, elements } from './dom';
import {
  CONTROL_PLANE_DEFAULT,
  normalizeControlPlaneUrl,
  normalizePolicy,
  type Policy,
} from './policy';
import { mountCredits } from './screens/credits';
import { mountDiagnostics } from './screens/diagnostics';
import { mountEnroll } from './screens/enroll';
import { mountLimits } from './screens/limits';
import { mountSetup } from './screens/setup';
import { mountStatus } from './screens/status';
import { stateLabel } from './statusText';

/**
 * App shell: tab navigation, the single notice region, and the initial policy
 * load. Screens own their own markup and behaviour; this file only wires them
 * to the controller.
 */

const POLL_INTERVAL_MS = 2_000;
let noticeTimer: number | undefined;

function notify(kind: NoticeKind, message: string): void {
  const region = element<HTMLElement>(document, '#notice');
  region.textContent = message;
  region.dataset.kind = kind;
  region.hidden = false;
  window.clearTimeout(noticeTimer);
  if (kind !== 'error') {
    noticeTimer = window.setTimeout(() => {
      region.hidden = true;
    }, 8_000);
  }
}

function readControlPlaneUrl(): string {
  try {
    return normalizeControlPlaneUrl(
      window.localStorage.getItem(CONTROL_PLANE_STORAGE_KEY) ??
        CONTROL_PLANE_DEFAULT,
    );
  } catch {
    return CONTROL_PLANE_DEFAULT;
  }
}

function setupTabs(initial: string): void {
  const tabs = elements<HTMLButtonElement>(document, '[role="tab"]');
  const panels = elements<HTMLElement>(document, '[role="tabpanel"]');

  const activate = (name: string, focus: boolean): void => {
    for (const tab of tabs) {
      const selected = tab.id === `tab-${name}`;
      tab.setAttribute('aria-selected', selected ? 'true' : 'false');
      tab.tabIndex = selected ? 0 : -1;
      if (selected && focus) {
        tab.focus();
      }
    }
    for (const panel of panels) {
      panel.hidden = panel.id !== `panel-${name}`;
    }
  };

  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      activate(tab.id.replace(/^tab-/, ''), false);
    });
    tab.addEventListener('keydown', (event) => {
      const index = tabs.indexOf(tab);
      let next = -1;
      if (event.key === 'ArrowRight') {
        next = (index + 1) % tabs.length;
      } else if (event.key === 'ArrowLeft') {
        next = (index - 1 + tabs.length) % tabs.length;
      } else if (event.key === 'Home') {
        next = 0;
      } else if (event.key === 'End') {
        next = tabs.length - 1;
      }
      if (next >= 0) {
        event.preventDefault();
        const target = tabs[next];
        if (target !== undefined) {
          activate(target.id.replace(/^tab-/, ''), true);
        }
      }
    });
  }

  activate(initial, false);
}

async function start(): Promise<void> {
  try {
    const dataDir = await api.dataDir();
    element<HTMLElement>(document, '#data-dir').textContent = dataDir;

    let savedPolicy: Policy | null = null;
    try {
      const loaded = await api.loadPolicy();
      savedPolicy = loaded === null ? null : normalizePolicy(loaded);
    } catch (error) {
      notify(
        'warning',
        `Saved limits could not be read: ${errorMessage(error)}`,
      );
    }

    const controller = new WorkerController({
      dataDir,
      initialPolicy: savedPolicy,
      controlPlaneUrl: readControlPlaneUrl(),
      notify,
    });

    mountSetup(controller);
    mountEnroll(controller);
    mountLimits(controller);
    mountStatus(controller);
    mountCredits(controller);
    mountDiagnostics(controller);

    const chip = element<HTMLElement>(document, '#app-state-chip');
    controller.subscribe(({ status }) => {
      const state = status?.state ?? 'DOWN';
      chip.textContent = stateLabel(state);
      chip.dataset.state = state;
      chip.hidden = false;
    });

    setupTabs(savedPolicy === null ? 'setup' : 'status');

    await controller.refreshStatus();
    window.setInterval(() => {
      if (!document.hidden) {
        void controller.refreshStatus();
      }
    }, POLL_INTERVAL_MS);
  } catch (error) {
    const line = element<HTMLElement>(document, '#boot-error');
    line.textContent = `EasyAI Worker could not start its screens: ${errorMessage(error)}`;
    line.hidden = false;
  }
}

void start();
