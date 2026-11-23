import { api, errorMessage, type WalletEvent } from '../api';
import type { Controller, StatusSnapshot } from '../controller';
import { element } from '../dom';

/**
 * Credits is a pure projection of the supervisor snapshot (Task 4). The
 * controller already polls every 2 seconds, so this screen only subscribes and
 * renders `status.wallet`; it never calls the control plane itself.
 *
 * Credits are beta and non-spendable: there is deliberately no buy, spend,
 * transfer, withdraw, or token control anywhere on this panel.
 */

const MISSING = '—';
const MAX_RECENT = 10;
const EMPTY_HINT = 'No credits yet. Keep the worker running and complete a job.';
const NO_RECENT_HINT = 'No recent activity.';
const STOPPED_HINT = 'Start the worker to sync your balance.';
const LOADING_HINT = 'Waiting for the first wallet sync…';

/**
 * The Tauri shell never returns a null status; it reports these states with
 * `wallet: None`. Treating them as stopped keeps the Credits panel from
 * waiting for a wallet that cannot arrive until the worker runs again.
 */
const STOPPED_STATES = new Set(['DOWN', 'PAUSED', 'ERROR']);

export interface CreditsEventView {
  id: string;
  label: string;
  amount: string;
  date: string;
}

export interface CreditsView {
  balance: string;
  today: string;
  lifetime: string;
  recent: CreditsEventView[];
  /** The wallet has never earned anything. */
  empty: boolean;
  /** A positive balance exists, but the visible history is empty. */
  noRecentActivity: boolean;
  stopped: boolean;
  /** A live worker that has not reported a wallet snapshot yet. */
  loading: boolean;
  error: string | null;
}

function formatUnits(units: number): string {
  if (!Number.isFinite(units)) {
    return MISSING;
  }
  return Math.trunc(units).toLocaleString('en-US');
}

function formatAmount(units: number): string {
  if (!Number.isFinite(units)) {
    return MISSING;
  }
  const formatted = formatUnits(Math.abs(units));
  return units < 0 ? `-${formatted}` : `+${formatted}`;
}

function formatDate(createdAt: string): string {
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) {
    return createdAt;
  }
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date);
}

function eventLabel(event: WalletEvent): string {
  if (event.kind === 'uptime_bonus') {
    return 'Availability bonus';
  }
  return event.modelKey === undefined || event.modelKey.length === 0
    ? 'Job reward'
    : `Job reward · ${event.modelKey}`;
}

function eventTime(event: WalletEvent): number {
  const time = Date.parse(event.createdAt);
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

/** Newest first, capped at the ten events the panel shows. */
function recentEvents(events: WalletEvent[]): CreditsEventView[] {
  return events
    .slice()
    .sort((left, right) => eventTime(right) - eventTime(left))
    .slice(0, MAX_RECENT)
    .map((event) => ({
      id: event.id,
      label: eventLabel(event),
      amount: formatAmount(event.amountUnits),
      date: formatDate(event.createdAt),
    }));
}

export function buildCreditsView(snapshot: StatusSnapshot): CreditsView {
  const status = snapshot.status;
  const stopped = status === null || STOPPED_STATES.has(status.state);
  if (stopped) {
    return {
      balance: MISSING,
      today: MISSING,
      lifetime: MISSING,
      recent: [],
      empty: false,
      noRecentActivity: false,
      stopped: true,
      loading: false,
      error: snapshot.error,
    };
  }

  const wallet = status.wallet;
  if (wallet === undefined) {
    return {
      balance: MISSING,
      today: MISSING,
      lifetime: MISSING,
      recent: [],
      empty: false,
      noRecentActivity: false,
      stopped: false,
      loading: true,
      error: snapshot.error,
    };
  }

  const recent = recentEvents(wallet.recent);
  const noActivity = recent.length === 0;
  return {
    balance: formatUnits(wallet.balanceUnits),
    today: formatUnits(wallet.todayEarnedUnits),
    lifetime: formatUnits(wallet.lifetimeEarnedUnits),
    recent,
    empty: noActivity && wallet.balanceUnits === 0,
    noRecentActivity: noActivity && wallet.balanceUnits > 0,
    stopped: false,
    loading: false,
    error: snapshot.error,
  };
}

export function mountCredits(controller: Controller): void {
  const balance = element<HTMLElement>(document, '#credits-balance');
  const today = element<HTMLElement>(document, '#credits-today');
  const lifetime = element<HTMLElement>(document, '#credits-lifetime');
  const list = element<HTMLUListElement>(document, '#credits-list');
  const emptyLine = element<HTMLElement>(document, '#credits-empty');
  const errorLine = element<HTMLElement>(document, '#credits-error');
  const recoveryCode = element<HTMLElement>(document, '#credits-recovery-code');
  const recoveryCopy = element<HTMLButtonElement>(
    document,
    '#credits-recovery-copy',
  );
  const recoveryStatus = element<HTMLElement>(
    document,
    '#credits-recovery-status',
  );

  let savedRecoveryCode: string | null = null;
  let recoveryLoadInFlight = false;

  const loadRecoveryCode = async (): Promise<void> => {
    if (recoveryLoadInFlight) {
      return;
    }
    recoveryLoadInFlight = true;
    try {
      const code = await api.readRecoveryCode();
      if (code === null || code.length === 0) {
        savedRecoveryCode = null;
        recoveryCode.textContent = 'Available after this computer enrolls.';
        recoveryCopy.hidden = true;
        recoveryStatus.textContent = '';
        return;
      }
      savedRecoveryCode = code;
      recoveryCode.textContent = code;
      recoveryCopy.hidden = false;
      recoveryStatus.textContent =
        'Anyone with this code can restore this wallet. Keep it private.';
    } catch (error) {
      recoveryStatus.textContent = `The recovery code could not be read: ${errorMessage(error)}`;
    } finally {
      recoveryLoadInFlight = false;
    }
  };

  recoveryCopy.addEventListener('click', () => {
    if (savedRecoveryCode === null) {
      return;
    }
    const clipboard = navigator.clipboard;
    if (clipboard === undefined) {
      recoveryStatus.textContent =
        'Copying is unavailable here. Select the code and copy it manually.';
      return;
    }
    void clipboard.writeText(savedRecoveryCode).then(
      () => {
        recoveryStatus.textContent = 'Recovery code copied.';
      },
      () => {
        recoveryStatus.textContent =
          'Copying failed. Select the code and copy it manually.';
      },
    );
  });

  void loadRecoveryCode();
  window.setInterval(() => {
    if (savedRecoveryCode === null) {
      void loadRecoveryCode();
    }
  }, 10_000);

  const render = (snapshot: StatusSnapshot): void => {
    const view = buildCreditsView(snapshot);
    balance.textContent = view.balance;
    today.textContent = view.today;
    lifetime.textContent = view.lifetime;

    const items = view.recent.map((event) => {
      const item = document.createElement('li');
      item.className = 'credits-event';

      const label = document.createElement('span');
      label.className = 'credits-event-label';
      label.textContent = event.label;

      const date = document.createElement('span');
      date.className = 'credits-event-date';
      date.textContent = event.date;

      const amount = document.createElement('span');
      amount.className = 'credits-event-amount';
      amount.textContent = event.amount;

      item.append(label, date, amount);
      return item;
    });
    list.replaceChildren(...items);
    list.hidden = view.recent.length === 0;

    if (view.stopped) {
      emptyLine.textContent = STOPPED_HINT;
      emptyLine.hidden = false;
    } else if (view.loading) {
      emptyLine.textContent = LOADING_HINT;
      emptyLine.hidden = false;
    } else if (view.empty) {
      emptyLine.textContent = EMPTY_HINT;
      emptyLine.hidden = false;
    } else if (view.noRecentActivity) {
      emptyLine.textContent = NO_RECENT_HINT;
      emptyLine.hidden = false;
    } else {
      emptyLine.textContent = '';
      emptyLine.hidden = true;
    }

    errorLine.textContent = view.error ?? '';
    errorLine.hidden = view.error === null;
  };

  controller.subscribe(render);
}
