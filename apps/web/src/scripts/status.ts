import {
  fetchPublicStatus,
  type PublicComponentStatus,
  type PublicStatus,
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
      const model = status.models.find((entry) => entry.key === 'lfm3') ?? status.models[0];
      return { raw: model?.p50TtftMs ?? null, format: 'duration' };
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

    if (status.status === 'unknown') {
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
    setSurfaces(status.status, status.status !== 'operational');
    renderValues(status);
    renderComponents(status);
    announce(status.status === 'operational' ? 'Network live' : 'Network degraded');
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

  const stopPolling = startPublicStatusPolling(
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
