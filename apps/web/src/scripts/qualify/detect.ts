export type Platform = 'windows' | 'macos' | 'linux' | 'other';

export interface HardwareEstimate {
  platform: Platform;
  mobile: boolean;
  cores: number;
  ramGb: number | null;
  vramGb: number | null;
  gpuName: string | null;
  webgpu: boolean;
  webgl: boolean;
  wasm: boolean;
}

interface GpuAdapterInfoLike {
  vendor?: string;
  architecture?: string;
  device?: string;
  description?: string;
}

interface GpuAdapterLike {
  info?: GpuAdapterInfoLike;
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

/**
 * Conservative VRAM estimates for dedicated desktop GPUs whose renderer
 * string is unambiguous. Laptop, mobile, integrated, and software renderers
 * return null: the browser cannot read exact VRAM, and guessing would
 * overstate the tier.
 */
const VRAM_RULES: ReadonlyArray<{ pattern: RegExp; vramGb: number }> = [
  { pattern: /rtx\s*4090/i, vramGb: 24 },
  { pattern: /rtx\s*4080/i, vramGb: 16 },
  { pattern: /rtx\s*4070\s*ti/i, vramGb: 12 },
  { pattern: /rtx\s*4070/i, vramGb: 12 },
  { pattern: /rtx\s*4060\s*ti/i, vramGb: 8 },
  { pattern: /rtx\s*4060/i, vramGb: 8 },
  { pattern: /rtx\s*3090/i, vramGb: 24 },
  { pattern: /rtx\s*3080\s*ti/i, vramGb: 12 },
  { pattern: /rtx\s*3080/i, vramGb: 10 },
  { pattern: /rtx\s*3070\s*ti/i, vramGb: 8 },
  { pattern: /rtx\s*3070/i, vramGb: 8 },
  { pattern: /rtx\s*3060\s*ti/i, vramGb: 8 },
  { pattern: /rtx\s*3060/i, vramGb: 12 },
  { pattern: /rtx\s*2080\s*ti/i, vramGb: 11 },
  { pattern: /rtx\s*2080/i, vramGb: 8 },
  { pattern: /rtx\s*2070/i, vramGb: 8 },
  { pattern: /rtx\s*2060/i, vramGb: 6 },
  { pattern: /gtx\s*1660/i, vramGb: 6 },
  { pattern: /gtx\s*1080\s*ti/i, vramGb: 11 },
  { pattern: /gtx\s*1080/i, vramGb: 8 },
  { pattern: /gtx\s*1070/i, vramGb: 8 },
  { pattern: /gtx\s*1060/i, vramGb: 6 },
  { pattern: /rx\s*7900\s*xtx/i, vramGb: 24 },
  { pattern: /rx\s*7900\s*xt/i, vramGb: 20 },
  { pattern: /rx\s*7800\s*xt/i, vramGb: 16 },
  { pattern: /rx\s*7700\s*xt/i, vramGb: 12 },
  { pattern: /rx\s*7600/i, vramGb: 8 },
  { pattern: /rx\s*6950/i, vramGb: 16 },
  { pattern: /rx\s*6900/i, vramGb: 16 },
  { pattern: /rx\s*6800\s*xt/i, vramGb: 16 },
  { pattern: /rx\s*6800/i, vramGb: 16 },
  { pattern: /rx\s*6700\s*xt/i, vramGb: 12 },
  { pattern: /rx\s*6600\s*xt/i, vramGb: 8 },
  { pattern: /rx\s*6600/i, vramGb: 8 },
  { pattern: /arc\s*a770/i, vramGb: 16 },
  { pattern: /arc\s*a750/i, vramGb: 8 },
  { pattern: /arc\s*a580/i, vramGb: 8 },
];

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

async function readGpu(gpu: GpuApiLike): Promise<{ webgpu: boolean; gpuName: string | null }> {
  let gpuName: string | null = null;

  try {
    const adapter = await withTimeout(
      gpu.requestAdapter({ powerPreference: 'high-performance' }),
      2000,
    );

    if (adapter) {
      let info = adapter.info;
      if (!info && typeof adapter.requestAdapterInfo === 'function') {
        info = (await withTimeout(adapter.requestAdapterInfo(), 1000)) ?? undefined;
      }
      gpuName = pickGpuName(info);
    }
  } catch {
    // Adapter probing is best effort. The worker benchmark still runs.
  }

  return { webgpu: true, gpuName };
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

function estimateVramGb(gpuName: string | null): number | null {
  if (!gpuName) return null;
  if (SHARED_OR_SOFTWARE_GPU.test(gpuName)) return null;
  if (LAPTOP_GPU.test(gpuName)) return null;

  for (const rule of VRAM_RULES) {
    if (rule.pattern.test(gpuName)) return rule.vramGb;
  }
  return null;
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

  if (!mobile && nav.gpu) {
    const probe = await readGpu(nav.gpu);
    webgpu = probe.webgpu;
    if (probe.gpuName) gpuName = probe.gpuName;
  }

  return {
    platform,
    mobile,
    cores,
    ramGb,
    vramGb: estimateVramGb(gpuName),
    gpuName,
    webgpu,
    webgl: webglProbe.webgl,
    wasm: hasWasm(),
  };
}
