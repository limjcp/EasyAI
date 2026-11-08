export type Platform = 'windows' | 'macos' | 'linux' | 'other';

export interface HardwareEstimate {
  platform: Platform;
  mobile: boolean;
  cores: number;
  ramGb: number | null;
  vramGb: number | null;
  vramConfident: boolean;
  gpuName: string | null;
  webgpu: boolean;
  webgl: boolean;
  wasm: boolean;
}

export interface VramLookup {
  vramGb: number | null;
  confident: boolean;
}

export interface GpuAdapterLimitsLike {
  maxBufferSize?: number;
  maxStorageBufferBindingSize?: number;
}

interface GpuAdapterInfoLike {
  vendor?: string;
  architecture?: string;
  device?: string;
  description?: string;
}

interface GpuAdapterLike {
  info?: GpuAdapterInfoLike;
  limits?: GpuAdapterLimitsLike;
  requestAdapterInfo?: () => Promise<GpuAdapterInfoLike>;
}

interface GpuApiLike {
  requestAdapter(options?: {
    powerPreference?: 'low-power' | 'high-performance';
  }): Promise<GpuAdapterLike | null>;
}

interface NavigatorWithHints extends Navigator {
  userAgentData?: { mobile?: boolean; platform?: string };
  deviceMemory?: number;
  gpu?: GpuApiLike;
}

interface WebglProbe {
  webgl: boolean;
  renderer: string | null;
}

interface VramRule {
  pattern: RegExp;
  vramGb: number;
  confident: boolean;
}

/**
 * Conservative renderer-string lookup. Ambiguous cards map to their lowest
 * plausible memory variant and are marked low confidence; an explicit memory
 * size, or a card whose desktop variants share one size, is confident.
 * Laptop, mobile, integrated, and software renderers are rejected below:
 * the browser cannot read exact VRAM, and guessing would overstate the tier.
 */
const VRAM_RULES: readonly VramRule[] = [
  { pattern: /rtx\s*4090/i, vramGb: 24, confident: true },
  { pattern: /rtx\s*4080/i, vramGb: 16, confident: true },
  { pattern: /rtx\s*4070\s*ti/i, vramGb: 12, confident: true },
  { pattern: /rtx\s*4070/i, vramGb: 12, confident: true },
  { pattern: /rtx\s*4060\s*ti[^0-9]*16\s*gb/i, vramGb: 16, confident: true },
  { pattern: /rtx\s*4060\s*ti/i, vramGb: 8, confident: false },
  { pattern: /rtx\s*4060/i, vramGb: 8, confident: true },
  { pattern: /rtx\s*3090/i, vramGb: 24, confident: true },
  { pattern: /rtx\s*3080[^0-9]*12\s*gb/i, vramGb: 12, confident: true },
  { pattern: /rtx\s*3080\s*ti/i, vramGb: 12, confident: true },
  { pattern: /rtx\s*3080/i, vramGb: 10, confident: false },
  { pattern: /rtx\s*3070\s*ti/i, vramGb: 8, confident: true },
  { pattern: /rtx\s*3070/i, vramGb: 8, confident: true },
  { pattern: /rtx\s*3060[^0-9]*12\s*gb/i, vramGb: 12, confident: true },
  { pattern: /rtx\s*3060[^0-9]*8\s*gb/i, vramGb: 8, confident: true },
  { pattern: /rtx\s*3060\s*ti/i, vramGb: 8, confident: true },
  { pattern: /rtx\s*3060/i, vramGb: 8, confident: false },
  { pattern: /rtx\s*2080\s*ti/i, vramGb: 11, confident: true },
  { pattern: /rtx\s*2080/i, vramGb: 8, confident: true },
  { pattern: /rtx\s*2070/i, vramGb: 8, confident: true },
  { pattern: /rtx\s*2060[^0-9]*12\s*gb/i, vramGb: 12, confident: true },
  { pattern: /rtx\s*2060/i, vramGb: 6, confident: false },
  { pattern: /gtx\s*1660/i, vramGb: 6, confident: true },
  { pattern: /gtx\s*1080\s*ti/i, vramGb: 11, confident: true },
  { pattern: /gtx\s*1080/i, vramGb: 8, confident: true },
  { pattern: /gtx\s*1070/i, vramGb: 8, confident: true },
  { pattern: /gtx\s*1060[^0-9]*6\s*gb/i, vramGb: 6, confident: true },
  { pattern: /gtx\s*1060[^0-9]*3\s*gb/i, vramGb: 3, confident: true },
  { pattern: /gtx\s*1060/i, vramGb: 3, confident: false },
  { pattern: /rx\s*7900\s*xtx/i, vramGb: 24, confident: true },
  { pattern: /rx\s*7900\s*xt/i, vramGb: 20, confident: true },
  { pattern: /rx\s*7800\s*xt/i, vramGb: 16, confident: true },
  { pattern: /rx\s*7700\s*xt/i, vramGb: 12, confident: true },
  { pattern: /rx\s*7600/i, vramGb: 8, confident: true },
  { pattern: /rx\s*6950/i, vramGb: 16, confident: true },
  { pattern: /rx\s*6900/i, vramGb: 16, confident: true },
  { pattern: /rx\s*6800\s*xt/i, vramGb: 16, confident: true },
  { pattern: /rx\s*6800/i, vramGb: 16, confident: true },
  { pattern: /rx\s*6700\s*xt/i, vramGb: 12, confident: true },
  { pattern: /rx\s*6600\s*xt/i, vramGb: 8, confident: true },
  { pattern: /rx\s*6600/i, vramGb: 8, confident: true },
  { pattern: /arc\s*a770/i, vramGb: 16, confident: true },
  { pattern: /arc\s*a750/i, vramGb: 8, confident: true },
  { pattern: /arc\s*a580/i, vramGb: 8, confident: true },
];

export function lookupVramGb(renderer: string): VramLookup {
  const name = renderer.trim();
  if (name.length === 0) return { vramGb: null, confident: false };
  if (SHARED_OR_SOFTWARE_GPU.test(name)) return { vramGb: null, confident: false };
  if (LAPTOP_GPU.test(name)) return { vramGb: null, confident: false };

  for (const rule of VRAM_RULES) {
    if (rule.pattern.test(name)) {
      return { vramGb: rule.vramGb, confident: rule.confident };
    }
  }
  return { vramGb: null, confident: false };
}

const SHARED_OR_SOFTWARE_GPU =
  /swiftshader|llvmpipe|software|microsoft basic|intel.*(uhd|hd graphics|iris)|radeon\s+(graphics|vega)|vega\s+\d+|apple\s+m\d|adreno|mali|powervr/i;

const LAPTOP_GPU = /laptop|mobile|max-q/i;

function detectMobile(nav: NavigatorWithHints): boolean {
  const hints = nav.userAgentData;
  if (hints && typeof hints.mobile === 'boolean') return hints.mobile;

  const ua = nav.userAgent;
  if (/iPad|Tablet|Android|Mobi|iPhone|iPod|Windows Phone/i.test(ua)) return true;

  // iPadOS 13+ reports a desktop Macintosh user agent.
  return /Macintosh/i.test(ua) && nav.maxTouchPoints > 1;
}

function detectPlatform(nav: NavigatorWithHints): Platform {
  const hintsPlatform = nav.userAgentData?.platform ?? '';
  const value = `${hintsPlatform} ${nav.userAgent}`.toLowerCase();

  if (value.includes('windows') || value.includes('win32') || value.includes('win64')) {
    return 'windows';
  }
  if (value.includes('mac') || value.includes('iphone') || value.includes('ipad')) {
    return 'macos';
  }
  if (value.includes('linux') || value.includes('android') || value.includes('cros')) {
    return 'linux';
  }
  return 'other';
}

function readCores(nav: NavigatorWithHints): number {
  const raw = nav.hardwareConcurrency;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0;
  return Math.floor(raw);
}

function readRamGb(nav: NavigatorWithHints): number | null {
  const raw = nav.deviceMemory;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null;
  return raw;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => resolve(null), timeoutMs);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      () => {
        window.clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

function pickGpuName(info: GpuAdapterInfoLike | undefined): string | null {
  if (!info) return null;
  for (const candidate of [info.description, info.device, info.architecture]) {
    if (typeof candidate !== 'string') continue;
    const name = candidate.trim();
    if (name.length === 0) continue;
    if (/unknown|generic/i.test(name)) continue;
    if (/^0x[0-9a-f]+$/i.test(name)) continue;
    return name;
  }
  return null;
}

async function readGpu(gpu: GpuApiLike): Promise<{
  webgpu: boolean;
  gpuName: string | null;
  limits: GpuAdapterLimitsLike | undefined;
}> {
  let gpuName: string | null = null;
  let limits: GpuAdapterLimitsLike | undefined;

  try {
    const adapter = await withTimeout(
      gpu.requestAdapter({ powerPreference: 'high-performance' }),
      2000,
    );

    if (adapter) {
      limits = adapter.limits;
      let info = adapter.info;
      if (!info && typeof adapter.requestAdapterInfo === 'function') {
        info = (await withTimeout(adapter.requestAdapterInfo(), 1000)) ?? undefined;
      }
      gpuName = pickGpuName(info);
    }
  } catch {
    // Adapter probing is best effort. The worker benchmark still runs.
  }

  return { webgpu: true, gpuName, limits };
}

function readWebgl(): WebglProbe {
  try {
    const canvas = document.createElement('canvas');
    const gl =
      canvas.getContext('webgl2', { failIfMajorPerformanceCaveat: false }) ??
      canvas.getContext('webgl', { failIfMajorPerformanceCaveat: false });

    if (!gl) return { webgl: false, renderer: null };

    const debug = gl.getExtension('WEBGL_debug_renderer_info') as {
      UNMASKED_RENDERER_WEBGL?: number;
    } | null;
    const raw =
      debug?.UNMASKED_RENDERER_WEBGL !== undefined
        ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL)
        : gl.getParameter(gl.RENDERER);
    const renderer = typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;

    const lose = gl.getExtension('WEBGL_lose_context') as { loseContext?: () => void } | null;
    lose?.loseContext?.();

    return { webgl: true, renderer };
  } catch {
    return { webgl: false, renderer: null };
  }
}

function hasWasm(): boolean {
  try {
    return (
      typeof WebAssembly === 'object' &&
      WebAssembly !== null &&
      typeof WebAssembly.instantiate === 'function'
    );
  } catch {
    return false;
  }
}

const MIB = 1024 * 1024;

/**
 * WebGPU does not expose total VRAM. Adapter limits are allocation ceilings,
 * not memory sizes, so they are used only as a conservative low-end signal:
 * an adapter stuck near WebGPU's default limits cannot be assumed to back a
 * high-tier GPU. Generous limits never raise an estimate. The cap lands on an
 * existing tier boundary and forces low confidence, so the UI never presents
 * the result as precise.
 */
function capFromAdapterLimits(limits: GpuAdapterLimitsLike | undefined): number | null {
  if (!limits) return null;

  const bufferSize =
    typeof limits.maxBufferSize === 'number' && Number.isFinite(limits.maxBufferSize)
      ? limits.maxBufferSize
      : null;
  const storageSize =
    typeof limits.maxStorageBufferBindingSize === 'number' &&
    Number.isFinite(limits.maxStorageBufferBindingSize)
      ? limits.maxStorageBufferBindingSize
      : null;
  const ceiling = bufferSize ?? storageSize;

  if (ceiling === null || ceiling <= 0) return null;
  if (ceiling <= 256 * MIB) return 4;
  if (ceiling <= 512 * MIB) return 8;
  if (ceiling <= 1024 * MIB) return 12;
  return null;
}

/**
 * Combine the renderer lookup with the WebGPU adapter limits. The renderer
 * supplies the model; the limits can cap it downward when the adapter reports
 * minimal allocation ceilings. Anything uncertain is marked low confidence.
 */
export function estimateVram(
  renderer: string | null,
  limits?: GpuAdapterLimitsLike,
): VramLookup {
  if (!renderer) return { vramGb: null, confident: false };

  const lookup = lookupVramGb(renderer);
  if (lookup.vramGb === null) return lookup;

  const cap = capFromAdapterLimits(limits);
  if (cap === null) return lookup;

  return {
    vramGb: Math.min(lookup.vramGb, cap),
    confident: false,
  };
}

/**
 * Read coarse hardware signals in the browser. This never sends data
 * anywhere: it only reads browser-exposed values plus a WebGL renderer
 * string and a WebGPU adapter request. Results are estimates; the native
 * worker app is authoritative.
 */
export async function detectHardware(): Promise<HardwareEstimate> {
  const nav = navigator as NavigatorWithHints;
  const mobile = detectMobile(nav);
  const platform = detectPlatform(nav);
  const cores = readCores(nav);
  const ramGb = readRamGb(nav);
  const webglProbe = readWebgl();

  let webgpu = Boolean(nav.gpu);
  let gpuName = webglProbe.renderer;
  let limits: GpuAdapterLimitsLike | undefined;

  if (!mobile && nav.gpu) {
    const probe = await readGpu(nav.gpu);
    webgpu = probe.webgpu;
    if (probe.gpuName) gpuName = probe.gpuName;
    limits = probe.limits;
  }

  const vram = estimateVram(gpuName, limits);

  return {
    platform,
    mobile,
    cores,
    ramGb,
    vramGb: vram.vramGb,
    vramConfident: vram.confident,
    gpuName,
    webgpu,
    webgl: webglProbe.webgl,
    wasm: hasWasm(),
  };
}
