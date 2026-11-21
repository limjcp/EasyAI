import { detectHardware, type HardwareEstimate, type Platform } from './detect';
import { classifyTier, isTier, TIER_META, type Tier } from './tiers';

export interface BenchmarkResult {
  score: number;
  samples: number[];
  kind: 'webgpu' | 'wasm';
}

/**
 * Wait for the benchmark worker to post a result. The worker is terminated
 * when the promise settles (result, error, or timeout).
 */
export function runBenchmark(worker: Worker, timeoutMs = 20_000): Promise<BenchmarkResult> {
  return new Promise((resolve, reject) => {
    let settled = false;

    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('messageerror', onMessageError);
      worker.removeEventListener('error', onError);
      worker.terminate();
      action();
    };

    const onMessage = (event: MessageEvent): void => {
      const data = event.data as {
        type?: unknown;
        score?: unknown;
        samples?: unknown;
        kind?: unknown;
        message?: unknown;
      } | null;
      if (!data || typeof data !== 'object' || typeof data.type !== 'string') return;

      if (data.type === 'error') {
        const message = typeof data.message === 'string' ? data.message : 'Benchmark failed';
        finish(() => reject(new Error(message)));
        return;
      }

      if (data.type !== 'result') return;

      const score = typeof data.score === 'number' && Number.isFinite(data.score) ? data.score : null;
      const kind = data.kind === 'webgpu' || data.kind === 'wasm' ? data.kind : null;
      const samples = Array.isArray(data.samples)
        ? data.samples.filter(
            (sample): sample is number => typeof sample === 'number' && Number.isFinite(sample),
          )
        : [];

      if (score === null || kind === null || samples.length === 0) {
        finish(() => reject(new Error('Benchmark returned an invalid result')));
        return;
      }

      finish(() => resolve({ score, samples, kind }));
    };

    const onError = (event: ErrorEvent): void => {
      finish(() => reject(new Error(event.message || 'Benchmark worker failed')));
    };

    const onMessageError = (): void => {
      finish(() => reject(new Error('Benchmark worker returned an unreadable message')));
    };

    const timer = window.setTimeout(() => {
      finish(() => reject(new Error('Benchmark timed out')));
    }, timeoutMs);

    worker.addEventListener('message', onMessage);
    worker.addEventListener('messageerror', onMessageError);
    worker.addEventListener('error', onError);
  });
}

const STORAGE_KEY = 'easyai-qualification';
const PAUSE_AFTER_MS = 5_000;

type QualifyState = 'ready' | 'scanning' | 'benchmarking' | 'result' | 'manual' | 'paused';
type StepState = 'pending' | 'active' | 'done' | 'error';

interface StoredCheck {
  tier: Tier;
  at: string;
}

interface SpecEntry {
  label: string;
  value: string;
}

interface ResultAction {
  label: string;
  href?: string;
  action?: 'retry' | 'rerun' | 'manual';
  primary?: boolean;
}

interface ResultView {
  tierLabel: string;
  tone: 'eligible' | 'limited' | 'muted' | 'error';
  model: string;
  modelNote: string;
  showEstimate: boolean;
  lowConfidence: boolean;
  meter: number | null;
  meterLabel: string;
  specs: SpecEntry[];
  note: string;
  fine: string;
  actions: ResultAction[];
}

function readStoredCheck(): StoredCheck | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredCheck> | null;
    if (!parsed || !isTier(parsed.tier) || typeof parsed.at !== 'string') return null;
    return { tier: parsed.tier, at: parsed.at };
  } catch {
    return null;
  }
}

function writeStoredCheck(tier: Tier): void {
  try {
    const record: StoredCheck = { tier, at: new Date().toISOString() };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(record));
  } catch {
    // Storage can be unavailable; the result still renders.
  }
}

function clearStoredCheck(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing to clear when storage is unavailable.
  }
}

function formatGb(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function platformLabel(platform: Platform): string {
  switch (platform) {
    case 'windows':
      return 'Windows';
    case 'macos':
      return 'macOS';
    case 'linux':
      return 'Linux';
    default:
      return 'Other OS';
  }
}

function formatScore(score: number): string {
  return new Intl.NumberFormat('en-US', {
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(score);
}

function detectedSpecs(
  hardware: HardwareEstimate,
  benchmark: BenchmarkResult | null,
  entered: boolean,
): SpecEntry[] {
  const memorySuffix = entered ? 'entered' : 'estimated';
  const specs: SpecEntry[] = [
    {
      label: 'OS',
      value: platformLabel(hardware.platform) + (hardware.mobile ? ' (mobile)' : ''),
    },
    { label: 'Graphics', value: hardware.gpuName ?? (entered ? 'Not entered' : 'Not detected') },
    {
      label: 'GPU memory',
      value:
        hardware.vramGb !== null
          ? `~${formatGb(hardware.vramGb)} GB (${memorySuffix})`
          : 'Not detected',
    },
    {
      label: 'System RAM',
      value:
        hardware.ramGb !== null
          ? `~${formatGb(hardware.ramGb)} GB (${memorySuffix})`
          : 'Not reported',
    },
    {
      label: 'CPU',
      value: hardware.cores > 0 ? `${hardware.cores} logical cores` : 'Not reported',
    },
  ];

  if (benchmark) {
    const label = benchmark.kind === 'webgpu' ? 'WebGPU' : 'CPU';
    specs.push({ label: 'Benchmark', value: `${label} compute, run locally` });
    specs.push({ label: 'Score', value: `${formatScore(benchmark.score)} (${label})` });
  }

  return specs;
}

function tierView(
  tier: Tier,
  hardware: HardwareEstimate,
  benchmark: BenchmarkResult | null,
  entered = false,
): ResultView {
  const meta = TIER_META[tier];
  const lowConfidence =
    entered ||
    !benchmark ||
    benchmark.kind === 'wasm' ||
    hardware.vramGb === null ||
    hardware.ramGb === null ||
    !hardware.vramConfident;
  const model = meta.modelStatus === 'planned' ? `${meta.model} (planned)` : meta.model;

  const fine = 'Nothing was uploaded. The native worker app is authoritative.';

  let note: string;
  if (entered) {
    note =
      'Based on the specs you entered. This is a low-confidence estimate; the worker app re-checks the machine and can revise the tier.';
  } else if (lowConfidence) {
    note =
      'Estimated from browser signals with low confidence. The worker app re-checks the machine and can revise the tier.';
  } else {
    note =
      'Estimated from browser signals. The worker app re-checks the machine and can revise the tier.';
  }

  return {
    tierLabel: meta.label,
    tone: meta.tone,
    model,
    modelNote: meta.today,
    showEstimate: true,
    lowConfidence,
    meter: meta.meter,
    meterLabel: `${meta.meter}% of the XL+ capacity band`,
    specs: detectedSpecs(hardware, benchmark, entered),
    note,
    fine,
    actions: [
      { label: 'Download the worker', href: '/download', primary: true },
      { label: 'Run it again', action: 'rerun' },
    ],
  };
}

function belowFloorView(hardware: HardwareEstimate, entered = false): ResultView {
  let reason: string;
  if (hardware.ramGb !== null && hardware.ramGb < 8) {
    reason = `This machine reports about ${formatGb(hardware.ramGb)} GB of system RAM. The worker floor is 8 GB.`;
  } else {
    reason =
      'The browser found no usable compute: fewer than 4 CPU cores and no GPU with at least 4 GB of memory.';
  }

  return {
    tierLabel: 'Below floor',
    tone: 'muted',
    model: 'None yet',
    modelNote: 'No catalog model fits this machine today. Smaller models are planned.',
    showEstimate: true,
    lowConfidence: true,
    meter: null,
    meterLabel: '',
    specs: detectedSpecs(hardware, null, entered),
    note: `${reason} This machine is below the worker floor. API access is separate; request it if you want to call the models.`,
    fine: 'Nothing was uploaded. The native worker app is authoritative.',
    actions: [
      { label: 'Request API access', href: '#invite', primary: true },
      { label: 'See requirements', href: '/contribute#requirements' },
    ],
  };
}

function phoneView(hardware: HardwareEstimate): ResultView {
  return {
    tierLabel: 'Phone or tablet',
    tone: 'muted',
    model: 'None today',
    modelNote: 'The worker app runs on Windows 10/11 x64 and macOS 11 Big Sur+.',
    showEstimate: false,
    lowConfidence: false,
    meter: null,
    meterLabel: '',
    specs: detectedSpecs(hardware, null, false),
    note: 'There is no mobile app and no phone contribution path today. You can still request API access.',
    fine: 'Nothing was uploaded. The native worker app is authoritative.',
    actions: [
      { label: 'Request API access', href: '#invite', primary: true },
      { label: 'How it works', href: '/how-it-works' },
    ],
  };
}

function otherOsView(hardware: HardwareEstimate): ResultView {
  return {
    tierLabel: 'Windows and macOS today',
    tone: 'muted',
    model: 'None today',
    modelNote: `This browser reports ${platformLabel(hardware.platform)}.`,
    showEstimate: false,
    lowConfidence: false,
    meter: null,
    meterLabel: '',
    specs: detectedSpecs(hardware, null, false),
    note: 'The worker app runs on Windows 10/11 64-bit and macOS 11 Big Sur or later. Automatic Ollama setup is Windows-only; on macOS, install Ollama and pull LFM3. Linux and other systems cannot contribute today.',
    fine: 'Nothing was uploaded. The native worker app is authoritative.',
    actions: [
      { label: 'Request API access', href: '#invite', primary: true },
      { label: 'How it works', href: '/how-it-works' },
    ],
  };
}

function unsupportedView(hardware: HardwareEstimate): ResultView {
  return {
    tierLabel: 'Manual check',
    tone: 'limited',
    model: 'Enter your specs',
    modelNote: 'The browser could not read enough detail for an automatic estimate.',
    showEstimate: false,
    lowConfidence: false,
    meter: null,
    meterLabel: '',
    specs: detectedSpecs(hardware, null, false),
    note: "This browser or device couldn't finish the local check. Enter specs manually below, or try again in another browser. Nothing was uploaded.",
    fine: 'Nothing was uploaded. The native worker app is authoritative.',
    actions: [
      { label: 'Enter specs manually', action: 'manual', primary: true },
      { label: 'Try again', action: 'retry' },
    ],
  };
}

function errorView(hardware: HardwareEstimate, message: string): ResultView {
  return {
    tierLabel: 'Check could not finish',
    tone: 'error',
    model: 'No estimate yet',
    modelNote: 'The local benchmark stopped before it produced a score.',
    showEstimate: false,
    lowConfidence: false,
    meter: null,
    meterLabel: '',
    specs: detectedSpecs(hardware, null, false),
    note: `The benchmark did not complete: ${message}. Nothing was uploaded.`,
    fine: 'Nothing was uploaded. The native worker app is authoritative.',
    actions: [
      { label: 'Try again', action: 'retry', primary: true },
      { label: 'Enter specs manually', action: 'manual' },
    ],
  };
}

/**
 * Wire the qualification module. Detection, benchmarking, and classification
 * all run locally; only a coarse tier and timestamp are kept in
 * `localStorage`. Nothing is uploaded from this module.
 */
export function startQualification(root: HTMLElement): void {
  const panel = root.querySelector<HTMLElement>('[data-qualify-panel]');
  const announcer = root.querySelector<HTMLElement>('[data-qualify-announcer]');
  const panels = Array.from(root.querySelectorAll<HTMLElement>('[data-qualify-state]'));
  const startButtons = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-qualify-start]'));
  const cancelButtons = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-qualify-cancel]'));
  const resumeButtons = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-qualify-resume]'));
  const notice = root.querySelector<HTMLElement>('[data-qualify-notice]');
  const progress = root.querySelector<HTMLProgressElement>('[data-qualify-progress]');
  const elapsedLabel = root.querySelector<HTMLElement>('[data-qualify-elapsed]');
  const lastBlock = root.querySelector<HTMLElement>('[data-qualify-last]');
  const lastText = root.querySelector<HTMLElement>('[data-qualify-last-text]');
  const clearButton = root.querySelector<HTMLButtonElement>('[data-qualify-clear]');
  const manualForm = root.querySelector<HTMLFormElement>('[data-manual-form]');
  const manualHeading = root.querySelector<HTMLElement>('[data-manual-heading]');
  const manualError = root.querySelector<HTMLElement>('[data-manual-error]');
  const manualBack = root.querySelector<HTMLButtonElement>('[data-qualify-manual-back]');

  const resultRoot = root.querySelector<HTMLElement>('[data-tier-result]');
  const resultHeading = root.querySelector<HTMLElement>('[data-result-heading]');
  const resultTier = root.querySelector<HTMLElement>('[data-result-tier]');
  const resultFlag = root.querySelector<HTMLElement>('[data-result-flag]');
  const resultModel = root.querySelector<HTMLElement>('[data-result-model]');
  const resultModelNote = root.querySelector<HTMLElement>('[data-result-model-note]');
  const resultConfidence = root.querySelector<HTMLElement>('[data-result-confidence]');
  const resultLow = root.querySelector<HTMLElement>('[data-result-low]');
  const resultMeter = root.querySelector<HTMLElement>('[data-result-meter]');
  const resultMeterFill = root.querySelector<HTMLElement>('[data-result-meter-fill]');
  const resultMeterLabel = root.querySelector<HTMLElement>('[data-result-meter-label]');
  const resultSpecs = root.querySelector<HTMLElement>('[data-result-specs]');
  const resultNote = root.querySelector<HTMLElement>('[data-result-note]');
  const resultFine = root.querySelector<HTMLElement>('[data-result-fine]');
  const resultActions = root.querySelector<HTMLElement>('[data-result-actions]');
  const startButton = startButtons[0] ?? null;

  if (!panel || panels.length === 0) return;

  let state: QualifyState = 'ready';
  let currentRun = 0;
  let running = false;
  let activeWorker: Worker | null = null;
  let elapsedTimer: number | undefined;
  let elapsedStartedAt = 0;
  let hideTimer: number | undefined;
  let lastAnnouncement = '';

  const setState = (next: QualifyState): void => {
    state = next;
    for (const item of panels) {
      item.hidden = item.dataset.qualifyState !== next;
    }
    panel.setAttribute(
      'aria-busy',
      next === 'scanning' || next === 'benchmarking' ? 'true' : 'false',
    );
  };

  const announce = (message: string): void => {
    if (!announcer || message === lastAnnouncement) return;
    lastAnnouncement = message;
    announcer.textContent = message;
  };

  const setNotice = (message: string | null): void => {
    if (!notice) return;
    notice.textContent = message ?? '';
    notice.hidden = !message;
  };

  const setStep = (index: number, stepState: StepState): void => {
    const row = root.querySelector<HTMLElement>(`[data-qualify-step="${index}"]`);
    if (!row) return;
    row.dataset.stepState = stepState;
    const status = row.querySelector<HTMLElement>('[data-step-status]');
    if (!status) return;
    const labels: Record<StepState, string> = {
      pending: 'Pending',
      active: 'Checking',
      done: 'Done',
      error: 'Error',
    };
    status.textContent = labels[stepState];
  };

  const resetSteps = (): void => {
    for (let index = 1; index <= 4; index += 1) setStep(index, 'pending');
    if (progress) {
      progress.value = 0;
      progress.textContent = '0 of 4 steps';
    }
  };

  const setProgress = (value: number): void => {
    if (!progress) return;
    progress.value = value;
    progress.textContent = `${value} of 4 steps`;
  };

  const stopElapsed = (): void => {
    if (elapsedTimer !== undefined) {
      window.clearInterval(elapsedTimer);
      elapsedTimer = undefined;
    }
  };

  const startElapsed = (): void => {
    stopElapsed();
    elapsedStartedAt = performance.now();
    const update = (): void => {
      if (!elapsedLabel) return;
      const seconds = Math.floor((performance.now() - elapsedStartedAt) / 1000);
      elapsedLabel.textContent = `Elapsed ${seconds}s`;
    };
    update();
    elapsedTimer = window.setInterval(update, 500);
  };

  const clearHideTimer = (): void => {
    if (hideTimer !== undefined) {
      window.clearTimeout(hideTimer);
      hideTimer = undefined;
    }
  };

  const renderLastCheck = (): void => {
    if (!lastBlock) return;
    const stored = readStoredCheck();
    if (!stored) {
      lastBlock.hidden = true;
      if (lastText) lastText.textContent = '';
      return;
    }

    const date = new Date(stored.at);
    const dateLabel = Number.isFinite(date.getTime())
      ? date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
      : 'Saved locally';
    if (lastText) lastText.textContent = `${TIER_META[stored.tier].label} · ${dateLabel}`;
    lastBlock.hidden = false;
  };

  const buildAction = (action: ResultAction): HTMLElement => {
    const classes = `button ${action.primary ? 'button--primary' : 'button--secondary'}`;

    if (action.href) {
      const link = document.createElement('a');
      link.className = classes;
      link.href = action.href;
      link.textContent = action.label;
      return link;
    }

    const button = document.createElement('button');
    button.type = 'button';
    button.className = classes;
    button.textContent = action.label;
    button.addEventListener('click', () => {
      if (action.action === 'manual') {
        openManual();
        return;
      }
      if (action.action === 'retry' || action.action === 'rerun') {
        void runCheck();
      }
    });
    return button;
  };

  const renderResult = (view: ResultView, tierToStore: Tier | null): void => {
    stopElapsed();
    running = false;

    if (tierToStore) {
      writeStoredCheck(tierToStore);
      renderLastCheck();
    }

    if (resultRoot) resultRoot.dataset.tone = view.tone;
    if (resultTier) resultTier.textContent = view.tierLabel;
    if (resultFlag) resultFlag.hidden = !view.showEstimate;
    if (resultModel) resultModel.textContent = view.model;
    if (resultModelNote) resultModelNote.textContent = view.modelNote;

    if (resultConfidence) resultConfidence.hidden = !view.showEstimate;
    if (resultLow) resultLow.hidden = !view.lowConfidence;

    if (resultMeter) {
      resultMeter.hidden = view.meter === null;
      if (view.meter !== null) {
        resultMeter.setAttribute('aria-valuenow', String(view.meter));
        resultMeter.setAttribute('aria-valuetext', view.meterLabel);
        resultMeter.setAttribute('aria-label', 'Capacity estimate');
        if (resultMeterFill) resultMeterFill.style.width = `${view.meter}%`;
        if (resultMeterLabel) resultMeterLabel.textContent = view.meterLabel;
      }
    }

    if (resultSpecs) {
      resultSpecs.replaceChildren();
      for (const spec of view.specs) {
        const wrapper = document.createElement('div');
        const term = document.createElement('dt');
        term.textContent = spec.label;
        const detail = document.createElement('dd');
        detail.textContent = spec.value;
        wrapper.append(term, detail);
        resultSpecs.append(wrapper);
      }
    }

    if (resultNote) resultNote.textContent = view.note;
    if (resultFine) resultFine.textContent = view.fine;

    if (resultActions) {
      resultActions.replaceChildren();
      for (const action of view.actions) resultActions.append(buildAction(action));
    }

    setState('result');
    window.requestAnimationFrame(() => resultHeading?.focus());
    announce(
      `Result ready: ${view.tierLabel}. ${view.showEstimate ? (view.lowConfidence ? 'Low confidence.' : 'Estimated.') : ''}`,
    );
  };

  const openManual = (): void => {
    if (manualError) {
      manualError.textContent = '';
      manualError.hidden = true;
    }
    setState('manual');
    window.requestAnimationFrame(() => manualHeading?.focus());
    announce('Enter specs manually. Nothing was uploaded.');
  };

  const cancel = (): void => {
    currentRun += 1;
    running = false;
    activeWorker?.terminate();
    activeWorker = null;
    stopElapsed();
    clearHideTimer();
    setState('ready');
    setNotice('Cancelled. Nothing was uploaded.');
    announce('Check cancelled.');
    startButton?.focus();
  };

  const pauseCheck = (): void => {
    currentRun += 1;
    running = false;
    activeWorker?.terminate();
    activeWorker = null;
    stopElapsed();
    clearHideTimer();
    setState('paused');
    announce('Check paused because this tab was hidden. Nothing was uploaded.');
    window.requestAnimationFrame(() => resumeButtons[0]?.focus());
  };

  const delay = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      window.setTimeout(resolve, ms);
    });

  const runCheck = async (): Promise<void> => {
    if (running) return;
    running = true;
    const runId = currentRun + 1;
    currentRun = runId;
    let hardware: HardwareEstimate | null = null;

    setNotice(null);
    setState('scanning');
    resetSteps();
    startButton?.blur();
    announce('Local check started. Nothing is uploaded.');

    try {
      const detection = detectHardware();

      setStep(1, 'active');
      setProgress(1);
      announce('Step 1 of 4: browser and operating system.');
      await delay(420);
      if (runId !== currentRun) return;
      setStep(1, 'done');

      setStep(2, 'active');
      setProgress(2);
      announce('Step 2 of 4: graphics adapter.');
      hardware = await detection;
      await delay(420);
      if (runId !== currentRun) return;
      setStep(2, 'done');

      setStep(3, 'active');
      setProgress(3);
      announce('Step 3 of 4: memory and CPU.');
      await delay(420);
      if (runId !== currentRun) return;
      setStep(3, 'done');

      setStep(4, 'active');
      setProgress(4);
      announce('Step 4 of 4: benchmark setup.');
      await delay(360);
      if (runId !== currentRun) return;
      setStep(4, 'done');

      if (hardware.mobile) {
        renderResult(phoneView(hardware), 'phone');
        return;
      }

      if (hardware.platform !== 'windows') {
        renderResult(otherOsView(hardware), null);
        return;
      }

      if (hardware.ramGb !== null && hardware.ramGb < 8) {
        renderResult(belowFloorView(hardware), 'below-floor');
        return;
      }

      const hasUsableGpu = hardware.vramGb !== null && hardware.vramGb >= 4;
      const hasUsableCompute = hasUsableGpu || hardware.cores >= 4;
      const tier = classifyTier(hardware);

      if (
        tier === 'below-floor' ||
        !hasUsableCompute ||
        (!hardware.webgpu && !hardware.webgl && !hardware.wasm)
      ) {
        renderResult(unsupportedView(hardware), null);
        return;
      }

      setState('benchmarking');
      startElapsed();
      announce('Running the local benchmark. This can take up to 20 seconds.');

      const worker = new Worker(new URL('./benchmark.worker.ts', import.meta.url), {
        type: 'module',
      });
      activeWorker = worker;

      let benchmark: BenchmarkResult;
      try {
        benchmark = await runBenchmark(worker);
      } catch (error) {
        if (runId !== currentRun) return;
        activeWorker = null;
        stopElapsed();
        renderResult(
          errorView(
            hardware,
            error instanceof Error && error.message ? error.message : 'The benchmark stopped.',
          ),
          null,
        );
        return;
      }

      if (runId !== currentRun) return;
      activeWorker = null;
      stopElapsed();

      const outcome = tier === 'phone' ? 'phone' : tier;
      renderResult(tierView(outcome, hardware, benchmark), outcome);
    } catch (error) {
      if (runId !== currentRun) return;
      running = false;
      stopElapsed();
      renderResult(
        errorView(
          hardware ?? {
            platform: 'other',
            mobile: false,
            cores: 0,
            ramGb: null,
            vramGb: null,
            vramConfident: false,
            gpuName: null,
            webgpu: false,
            webgl: false,
            wasm: false,
          },
          error instanceof Error && error.message ? error.message : 'The check stopped.',
        ),
        null,
      );
    }
  };

  const onVisibilityChange = (): void => {
    if (document.hidden) {
      if (!running || state !== 'scanning' && state !== 'benchmarking') return;
      clearHideTimer();
      hideTimer = window.setTimeout(() => {
        hideTimer = undefined;
        if (document.hidden && running) pauseCheck();
      }, PAUSE_AFTER_MS);
      return;
    }

    clearHideTimer();
  };

  for (const button of startButtons) {
    button.addEventListener('click', () => {
      void runCheck();
    });
  }

  for (const button of cancelButtons) button.addEventListener('click', cancel);
  for (const button of resumeButtons) {
    button.addEventListener('click', () => {
      void runCheck();
    });
  }

  clearButton?.addEventListener('click', () => {
    clearStoredCheck();
    renderLastCheck();
    announce('Saved result cleared.');
    startButton?.focus();
  });

  manualBack?.addEventListener('click', () => {
    setState('ready');
    startButton?.focus();
    announce('Back to the pre-flight check.');
  });

  manualForm?.addEventListener('submit', (event) => {
    event.preventDefault();

    const data = new FormData(manualForm);
    const ramGb = Number(data.get('ram'));
    const cores = Number(data.get('cores'));
    const vramValue = String(data.get('vram') ?? 'unknown');
    const platformValue = String(data.get('platform') ?? 'windows') as Platform;
    const deviceValue = String(data.get('device') ?? 'desktop');

    const errors: string[] = [];
    if (!Number.isFinite(ramGb) || ramGb < 1 || ramGb > 2048) {
      errors.push('Enter system RAM in GB (1–2048).');
    }
    if (!Number.isFinite(cores) || cores < 1 || cores > 512) {
      errors.push('Enter CPU cores (1–512).');
    }

    const vramGb =
      vramValue === 'unknown' || vramValue === 'none' || vramValue === ''
        ? null
        : Number(vramValue);
    if (vramGb !== null && (!Number.isFinite(vramGb) || vramGb < 0 || vramGb > 256)) {
      errors.push('Choose a GPU memory option.');
    }

    if (errors.length > 0) {
      if (manualError) {
        manualError.textContent = errors.join(' ');
        manualError.hidden = false;
      }
      manualForm.querySelector<HTMLElement>('input')?.focus();
      return;
    }

    const hardware: HardwareEstimate = {
      platform: platformValue,
      mobile: deviceValue === 'phone',
      cores: Math.floor(cores),
      ramGb,
      vramGb,
      vramConfident: vramGb !== null,
      gpuName: null,
      webgpu: false,
      webgl: false,
      wasm: true,
    };

    if (hardware.mobile) {
      renderResult(phoneView(hardware), null);
      return;
    }

    if (hardware.platform !== 'windows') {
      renderResult(otherOsView(hardware), null);
      return;
    }

    const tier = classifyTier(hardware);
    if (tier === 'below-floor') {
      renderResult(belowFloorView(hardware, true), tier);
      return;
    }

    renderResult(tierView(tier, hardware, null, true), tier);
  });

  document.addEventListener('visibilitychange', onVisibilityChange);

  renderLastCheck();
  setState('ready');
  setNotice(null);
}
