import {
  fetchPublicStatus,
  type PublicComponentStatus,
  type PublicStatus,
  type PublicStatusLevel,
} from '../lib/public-api';

const POLL_INTERVAL_MS = 30_000;
const COUNT_UP_MS = 600;
const DASH = '—';

type ValueFormat = 'integer' | 'compact' | 'duration';

interface StatusValue {
  raw: number | null;
  format: ValueFormat;
}

const integerFormatter = new Intl.NumberFormat('en-US');
const compactFormatter = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumFractionDigits: 1,
});

function formatInteger(value: number): string {
  return integerFormatter.format(Math.max(0, Math.round(value)));
}

function formatCompact(value: number): string {
  return compactFormatter.format(Math.max(0, Math.round(value)));
}

function formatDuration(value: number): string {
  if (value < 1000) return `${Math.round(value)} ms`;
  return `${(value / 1000).toFixed(1)} s`;
}

function formatterFor(format: ValueFormat): (value: number) => string {
  if (format === 'compact') return formatCompact;
  if (format === 'duration') return formatDuration;
  return formatInteger;
}

function valueFor(status: PublicStatus, key: string): StatusValue {
  switch (key) {
    case 'workers.active':
      return { raw: status.workers.active, format: 'integer' };
    case 'workers.total':
      return { raw: status.workers.total, format: 'integer' };
    case 'models.live':
      return { raw: status.models.length, format: 'integer' };
    case 'jobs24h':
      return { raw: status.jobs24h, format: 'integer' };
    case 'tokens24h':
      return { raw: status.tokens24h, format: 'compact' };
    case 'p50': {
      // The top-level value is the median across user jobs in the last 24h.
      // Do not substitute a per-model p50: the label and population differ.
      return { raw: status.p50TtftMs ?? null, format: 'duration' };
    }
    default:
      return { raw: null, format: 'integer' };
  }
}

function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export type PublicStatusListener = (status: PublicStatus | null) => void;

export interface PublicStatusPollingOptions {
  /** Called whenever polling pauses: hidden tab, `pagehide`, or cleanup. */
  onPause?: () => void;
  /**
   * Called once with a function that runs an immediate poll while the tab is
   * visible. Surfaces use it when a fresh snapshot is needed outside the
   * regular 30 s cadence, such as after a capacity error.
   */
  onRefreshReady?: (refresh: () => void) => void;
}

/**
 * Poll the public status endpoint every 30 seconds while the tab is visible.
 *
 * The first request runs immediately when the tab is visible. Each request is
 * aborted by the next one, on `pagehide`, and on cleanup. Hiding the tab
 * pauses polling; returning to it triggers an immediate refresh. The listener
 * receives `null` when the endpoint fails or returns an invalid payload.
 * Returns a cleanup function.
 */
export function startPublicStatusPolling(
  listener: PublicStatusListener,
  options: PublicStatusPollingOptions = {},
): () => void {
  let disposed = false;
  let pollTimer: number | undefined;
  let request: AbortController | null = null;

  const clearTimer = (): void => {
    if (pollTimer !== undefined) {
      window.clearTimeout(pollTimer);
      pollTimer = undefined;
    }
  };

  const pause = (): void => {
    clearTimer();
    request?.abort();
    request = null;
    options.onPause?.();
  };

  const schedule = (): void => {
    if (disposed) return;
    clearTimer();
    if (document.visibilityState !== 'visible') return;
    pollTimer = window.setTimeout(() => {
      void load();
    }, POLL_INTERVAL_MS);
  };

  const load = async (): Promise<void> => {
    if (disposed || document.visibilityState !== 'visible') return;

    request?.abort();
    const current = new AbortController();
    request = current;

    const status = await fetchPublicStatus(current.signal);
    if (disposed || current.signal.aborted) return;

    listener(status);
    schedule();
  };

  const onVisibilityChange = (): void => {
    if (disposed) return;
    if (document.visibilityState === 'visible') {
      void load();
      return;
    }
    pause();
  };

  const onPageHide = (): void => {
    request?.abort();
    request = null;
    pause();
  };

  options.onRefreshReady?.(() => {
    void load();
  });

  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('pagehide', onPageHide);

  if (document.visibilityState === 'visible') void load();

  return () => {
    disposed = true;
    request?.abort();
    request = null;
    pause();
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('pagehide', onPageHide);
  };
}

/**
 * The effective public status, after applying freshness and capacity rules.
 *
 * `unknown` is an explicit unknown payload. `delayed` is a stale snapshot.
 * A null payload (failure) is treated as unavailable.
 */
export type PublicStatusDisplayLevel =
  | 'operational'
  | 'degraded'
  | 'unknown'
  | 'delayed';

export function effectivePublicStatus(
  status: PublicStatus | null,
): PublicStatusDisplayLevel {
  if (!status) return 'unknown';
  if (status.status === 'unknown') return 'unknown';

  const parsed = Date.parse(status.generatedAt);
  const stale =
    !Number.isFinite(parsed) ||
    Date.now() - parsed > status.staleAfterSeconds * 1000;
  if (stale) return 'delayed';

  const componentsHealthy =
    status.components.gateway === 'operational' &&
    status.components.scheduler === 'operational' &&
    status.components.workerNetwork === 'operational';

  return status.status === 'operational' &&
    status.workers.active > 0 &&
    status.models.length > 0 &&
    componentsHealthy
    ? 'operational'
    : 'degraded';
}

interface StatusBus {
  listeners: Set<PublicStatusListener>;
  pauseCallbacks: Set<() => void>;
  stop: () => void;
  refresh: () => void;
  lastStatus: PublicStatus | null;
  hasResult: boolean;
}

let statusBus: StatusBus | null = null;

/**
 * Subscribe to one shared status poll per page.
 *
 * Every subscriber receives the same snapshot and the same visibility pause
 * and resume behavior as `startPublicStatusPolling`. The first subscriber
 * starts the poller; the last one stops it. Later subscribers receive the
 * latest known snapshot immediately, so page and chrome consumers cannot
 * disagree.
 */
export function subscribePublicStatus(
  listener: PublicStatusListener,
  options: PublicStatusPollingOptions = {},
): () => void {
  if (!statusBus) {
    const bus: StatusBus = {
      listeners: new Set(),
      pauseCallbacks: new Set(),
      stop: () => {},
      refresh: () => {},
      lastStatus: null,
      hasResult: false,
    };

    statusBus = bus;
    bus.stop = startPublicStatusPolling(
      (status) => {
        bus.lastStatus = status;
        bus.hasResult = true;
        for (const current of Array.from(bus.listeners)) current(status);
      },
      {
        onPause: () => {
          for (const callback of Array.from(bus.pauseCallbacks)) callback();
        },
        onRefreshReady: (refresh) => {
          bus.refresh = refresh;
        },
      },
    );
  }

  const bus = statusBus;
  bus.listeners.add(listener);
  if (options.onPause) bus.pauseCallbacks.add(options.onPause);
  if (bus.hasResult) listener(bus.lastStatus);

  return () => {
    bus.listeners.delete(listener);
    if (options.onPause) bus.pauseCallbacks.delete(options.onPause);
    if (bus.listeners.size === 0) {
      bus.stop();
      if (statusBus === bus) statusBus = null;
    }
  };
}

/**
 * Run an immediate status check through the shared poller, if one is running
 * and the tab is visible. Use it after a capacity failure so the capacity line
 * and composer catch up without waiting for the next 30 s tick.
 */
export function refreshPublicStatus(): void {
  statusBus?.refresh();
}

/**
 * Start polling the public status endpoint and writing the result into the
 * provided root. Only `[data-status-value]` elements inside the root are
 * touched, and only when the tab is visible. Returns a cleanup function.
 */
export function startStatusPolling(root: HTMLElement): () => void {
  let disposed = false;
  let tickerTimer: number | undefined;
  let generatedAtMs: number | null = null;
  let renderGeneration = 0;

  const header = root.querySelector<HTMLElement>('[data-status-header]');
  const announcer = root.querySelector<HTMLElement>('[data-status-announcer]');
  let lastAnnouncement = '';

  const surfaces = (): HTMLElement[] => [
    root,
    ...root.querySelectorAll<HTMLElement>('[data-status-surface]'),
  ];

  const setSurfaces = (level: PublicStatus['status'], stale: boolean): void => {
    for (const surface of surfaces()) {
      surface.dataset.status = level;
      if (stale) surface.dataset.stale = 'true';
      else delete surface.dataset.stale;
    }
  };

  const setHeader = (text: string): void => {
    if (header) header.textContent = text;
  };

  const announce = (message: string): void => {
    if (!announcer || message === lastAnnouncement) return;
    lastAnnouncement = message;
    announcer.textContent = message;
  };

  const updateAge = (): void => {
    if (generatedAtMs === null) return;
    const seconds = Math.max(0, Math.floor((Date.now() - generatedAtMs) / 1000));
    setHeader(`LIVE · updated ${seconds}s`);
  };

  const stopTicker = (): void => {
    if (tickerTimer !== undefined) {
      window.clearInterval(tickerTimer);
      tickerTimer = undefined;
    }
  };

  const startTicker = (): void => {
    stopTicker();
    updateAge();
    tickerTimer = window.setInterval(updateAge, 1000);
  };

  const animateValue = (
    element: HTMLElement,
    target: number,
    formatter: (value: number) => string,
  ): void => {
    if (target === 0 || prefersReducedMotion()) {
      element.textContent = formatter(target);
      return;
    }

    const generation = renderGeneration;
    const startedAt = performance.now();
    const step = (now: number): void => {
      if (disposed || generation !== renderGeneration) return;
      const progress = Math.min(1, (now - startedAt) / COUNT_UP_MS);
      const eased = 1 - Math.pow(1 - progress, 3);
      element.textContent = formatter(target * eased);
      if (progress < 1) {
        window.requestAnimationFrame(step);
      } else {
        element.textContent = formatter(target);
      }
    };

    window.requestAnimationFrame(step);
  };

  const clearValues = (): void => {
    root.querySelectorAll<HTMLElement>('[data-status-value]').forEach((element) => {
      element.textContent = DASH;
      delete element.dataset.statusInit;
    });
  };

  const renderValues = (status: PublicStatus): void => {
    root.querySelectorAll<HTMLElement>('[data-status-value]').forEach((element) => {
      const { raw, format } = valueFor(status, element.dataset.statusValue ?? '');
      if (raw === null) {
        element.textContent = DASH;
        return;
      }

      const formatter = formatterFor(format);
      if (element.dataset.statusInit === 'true') {
        element.textContent = formatter(raw);
        return;
      }

      element.dataset.statusInit = 'true';
      animateValue(element, raw, formatter);
    });
  };

  const renderComponents = (status: PublicStatus | null): void => {
    root.querySelectorAll<HTMLElement>('[data-status-component]').forEach((element) => {
      const name = element.dataset.statusComponent ?? '';
      let state: PublicComponentStatus = 'unknown';

      if (status && name === 'client') state = 'operational';
      else if (status && name === 'gateway') state = status.components.gateway;
      else if (status && name === 'scheduler') state = status.components.scheduler;
      else if (status && name === 'workerNetwork') state = status.components.workerNetwork;

      element.dataset.state = state;
      const stateLabel = element.querySelector<HTMLElement>('[data-status-component-state]');
      if (stateLabel) stateLabel.textContent = state;
    });
  };

  const renderStatus = (status: PublicStatus): void => {
    renderGeneration += 1;
    const view = effectivePublicStatus(status);

    if (view === 'unknown') {
      generatedAtMs = null;
      stopTicker();
      setSurfaces('unknown', true);
      setHeader('Status unavailable');
      announce('Network status is unavailable');
      clearValues();
      renderComponents(null);
      return;
    }

    const parsed = Date.parse(status.generatedAt);
    generatedAtMs = Number.isFinite(parsed) ? Math.min(parsed, Date.now()) : Date.now();
    renderValues(status);

    if (view === 'delayed') {
      stopTicker();
      setSurfaces('unknown', true);
      setHeader('Data delayed');
      announce('Network data is delayed');
      renderComponents(null);
      return;
    }

    setSurfaces(view, view !== 'operational');
    renderComponents(status);
    announce(view === 'operational' ? 'Network live' : 'Network degraded');
    startTicker();
  };

  const renderFailure = (): void => {
    renderGeneration += 1;
    generatedAtMs = null;
    stopTicker();
    setSurfaces('unknown', true);
    setHeader('Data delayed');
    announce('Network data is delayed');
    clearValues();
    renderComponents(null);
  };

  setSurfaces('unknown', true);

  const stopPolling = subscribePublicStatus(
    (status) => {
      if (status) renderStatus(status);
      else renderFailure();
    },
    { onPause: stopTicker },
  );

  return () => {
    disposed = true;
    stopPolling();
  };
}

const COMPONENT_CHIPS: Record<
  PublicComponentStatus,
  { status: 'live' | 'limited' | 'unknown'; label: string }
> = {
  operational: { status: 'live', label: 'Operational' },
  degraded: { status: 'limited', label: 'Degraded' },
  unknown: { status: 'unknown', label: 'Status unavailable' },
};

function formatUtc(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return 'unknown time';
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function componentState(
  status: PublicStatus | null,
  name: string,
): PublicComponentStatus {
  if (!status) return 'unknown';
  if (name === 'gateway') return status.components.gateway;
  if (name === 'scheduler') return status.components.scheduler;
  if (name === 'workerNetwork') return status.components.workerNetwork;
  return 'unknown';
}

function setText(root: HTMLElement, selector: string, text: string): void {
  const element = root.querySelector<HTMLElement>(selector);
  if (element) element.textContent = text;
}

/**
 * Render the full `/status` page from the public status endpoint.
 *
 * Uses the same visibility-aware 30 s poller as the home network panel. On a
 * failed refresh the last successful values stay in place and the banner
 * switches to "Data delayed"; no state is ever painted green without a fresh
 * operational snapshot.
 */
export function startStatusPage(root: HTMLElement): () => void {
  let disposed = false;
  let lastKnown: PublicStatus | null = null;
  let lastAnnouncement = '';

  const announce = (message: string): void => {
    if (disposed || message === lastAnnouncement) return;
    lastAnnouncement = message;
    setText(root, '[data-status-announcer]', message);
  };

  const setSurface = (level: PublicStatusLevel, stale: boolean): void => {
    root.dataset.status = level;
    if (stale) root.dataset.stale = 'true';
    else delete root.dataset.stale;

    const banner = root.querySelector<HTMLElement>('[data-status-banner]');
    if (banner) {
      banner.dataset.status = level;
      if (stale) banner.dataset.stale = 'true';
      else delete banner.dataset.stale;
    }
  };

  const renderBanner = (
    level: PublicStatusLevel,
    stale: boolean,
    label: string,
    detail: string,
    time: string,
  ): void => {
    setSurface(level, stale);
    setText(root, '[data-status-banner-label]', label);
    setText(root, '[data-status-banner-detail]', detail);
    setText(root, '[data-status-banner-time]', time);
  };

  const clearValues = (): void => {
    root.querySelectorAll<HTMLElement>('[data-status-value]').forEach((element) => {
      element.textContent = DASH;
    });
  };

  const renderValues = (status: PublicStatus): void => {
    root.querySelectorAll<HTMLElement>('[data-status-value]').forEach((element) => {
      const { raw, format } = valueFor(status, element.dataset.statusValue ?? '');
      element.textContent = raw === null ? DASH : formatterFor(format)(raw);
    });
  };

  const renderComponents = (status: PublicStatus | null): void => {
    root.querySelectorAll<HTMLElement>('[data-status-component]').forEach((element) => {
      const state = componentState(status, element.dataset.statusComponent ?? '');
      element.dataset.state = state;

      const chip = element.querySelector<HTMLElement>('[data-status-chip]');
      const chipLabel = chip?.querySelector<HTMLElement>('.status-chip__label');
      const mapped = COMPONENT_CHIPS[state];
      if (chip) chip.dataset.status = mapped.status;
      if (chipLabel) chipLabel.textContent = mapped.label;
    });
  };

  /**
   * A stale or failed snapshot must not leave green component or model chips
   * on screen. Values stay; component and model states switch to unavailable,
   * while the banner carries the single "Data delayed" label.
   */
  const markDelayed = (): void => {
    root.querySelectorAll<HTMLElement>('[data-status-component]').forEach((element) => {
      element.dataset.state = 'unknown';
      const chip = element.querySelector<HTMLElement>('[data-status-chip]');
      const chipLabel = chip?.querySelector<HTMLElement>('.status-chip__label');
      if (chip) chip.dataset.status = 'unknown';
      if (chipLabel) chipLabel.textContent = 'Status unavailable';
    });

    root.querySelectorAll<HTMLElement>('.status-table__state').forEach((element) => {
      element.dataset.state = 'unknown';
      const label = element.lastChild;
      if (label) label.textContent = 'Unknown';
    });
  };

  const emptyRow = (body: HTMLElement, message: string, columns: number): void => {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = columns;
    cell.className = 'status-table__empty';
    cell.textContent = message;
    row.append(cell);
    body.append(row);
  };

  const renderModels = (status: PublicStatus | null): void => {
    const body = root.querySelector<HTMLElement>('[data-status-models]');
    if (!body) return;

    body.replaceChildren();

    const models = status?.models ?? [];
    if (models.length === 0) {
      emptyRow(
        body,
        status
          ? 'No model is reporting an active worker.'
          : 'Model availability is unavailable.',
        4,
      );
      return;
    }

    for (const model of models) {
      const row = document.createElement('tr');

      const modelCell = document.createElement('th');
      modelCell.scope = 'row';
      modelCell.textContent = `${model.key} · ${model.revision}`;

      const stateCell = document.createElement('td');
      const state = document.createElement('span');
      state.className = 'status-table__state';
      state.dataset.state = model.status === 'active' ? 'live' : 'unknown';
      const dot = document.createElement('span');
      dot.className = 'status-table__dot';
      dot.setAttribute('aria-hidden', 'true');
      state.append(dot, document.createTextNode(model.status === 'active' ? 'Active' : model.status));
      stateCell.append(state);

      const workersCell = document.createElement('td');
      workersCell.className = 'tabular';
      workersCell.textContent = formatInteger(model.activeWorkers);

      const ttftCell = document.createElement('td');
      ttftCell.className = 'tabular';
      ttftCell.textContent =
        typeof model.p50TtftMs === 'number' ? formatDuration(model.p50TtftMs) : DASH;

      row.append(modelCell, stateCell, workersCell, ttftCell);
      body.append(row);
    }
  };

  const renderCapacity = (status: PublicStatus | null): void => {
    const body = root.querySelector<HTMLElement>('[data-status-capacity]');
    if (!body) return;

    body.replaceChildren();

    const models = [...(status?.models ?? [])].sort(
      (a, b) => b.activeWorkers - a.activeWorkers,
    );
    const total = models.reduce((sum, model) => sum + model.activeWorkers, 0);

    if (models.length === 0) {
      emptyRow(body, status ? 'No active workers are reported.' : 'Capacity is unavailable.', 3);
      return;
    }

    for (const model of models) {
      const share = total > 0 ? (model.activeWorkers / total) * 100 : 0;
      const row = document.createElement('tr');

      const modelCell = document.createElement('th');
      modelCell.scope = 'row';
      modelCell.textContent = model.key;

      const workersCell = document.createElement('td');
      workersCell.className = 'tabular';
      workersCell.textContent = formatInteger(model.activeWorkers);

      const shareCell = document.createElement('td');
      const meter = document.createElement('span');
      meter.className = 'capacity__meter';
      meter.setAttribute('aria-hidden', 'true');
      const fill = document.createElement('span');
      fill.className = 'capacity__fill';
      fill.style.width = `${share.toFixed(1)}%`;
      meter.append(fill);

      const percent = document.createElement('span');
      percent.className = 'capacity__percent tabular';
      percent.textContent = `${Math.round(share)}%`;
      shareCell.append(meter, percent);

      row.append(modelCell, workersCell, shareCell);
      body.append(row);
    }
  };

  const renderStatus = (status: PublicStatus): void => {
    lastKnown = status;
    const updated = formatUtc(status.generatedAt);
    const view = effectivePublicStatus(status);

    renderValues(status);
    renderComponents(status);
    renderModels(status);
    renderCapacity(status);

    if (view === 'unknown') {
      markDelayed();
      renderBanner(
        'unknown',
        true,
        'Status unavailable',
        'The status endpoint returned an unknown state. No system is marked operational.',
        `Updated ${updated} · every 30s while visible`,
      );
      announce('Network status is unavailable');
      return;
    }

    if (view === 'delayed') {
      markDelayed();
      renderBanner(
        'unknown',
        true,
        'Data delayed',
        'This snapshot is older than its freshness window. The page keeps the last values until a new check succeeds.',
        `Last successful update ${updated} · retrying every 30s while visible`,
      );
      announce('Network data is delayed');
      return;
    }

    if (view === 'operational') {
      renderBanner(
        'operational',
        false,
        'All systems operational',
        'The API, scheduler, and worker network are reporting normally.',
        `Updated ${updated} · every 30s while visible`,
      );
      announce('Network live');
      return;
    }

    renderBanner(
      'degraded',
      false,
      'Degraded',
      'Some capacity is unavailable. The components below show what is reporting.',
      `Updated ${updated} · every 30s while visible`,
    );
    announce('Network degraded');
  };

  const renderFailure = (): void => {
    if (lastKnown) {
      renderBanner(
        'unknown',
        true,
        'Data delayed',
        'The status endpoint did not respond. Showing the last successful values.',
        `Last successful update ${formatUtc(lastKnown.generatedAt)} · retrying every 30s while visible`,
      );
    } else {
      renderBanner(
        'unknown',
        true,
        'Data delayed',
        'The status endpoint did not respond. Values are unavailable; retrying while this tab is visible.',
        'No successful update yet',
      );
      clearValues();
      renderComponents(null);
      renderModels(null);
      renderCapacity(null);
    }
    markDelayed();
    announce('Network data is delayed');
  };

  setSurface('unknown', true);

  const stopPolling = subscribePublicStatus((status) => {
    if (status) renderStatus(status);
    else renderFailure();
  });

  return () => {
    disposed = true;
    stopPolling();
  };
}
