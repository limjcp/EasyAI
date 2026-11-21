export type Tier =
  | 'cpu'
  | 'entry'
  | 'standard'
  | 'large'
  | 'xl'
  | 'xl-plus'
  | 'below-floor'
  | 'phone';

export interface TierInput {
  vramGb: number | null;
  ramGb: number | null;
  cores: number;
  mobile: boolean;
  platform: string;
}

export interface TierMeta {
  label: string;
  model: string;
  modelStatus: 'live' | 'planned' | 'none';
  summary: string;
  today: string;
  /** Coarse capacity estimate for the result meter, 0–100. */
  meter: number;
  tone: 'eligible' | 'limited' | 'muted';
}

export const TIER_META: Record<Tier, TierMeta> = {
  cpu: {
    label: 'CPU',
    model: 'LFM3-1.7B',
    modelStatus: 'live',
    summary: 'No usable GPU detected. 8 GB RAM and 4+ CPU cores meet the CPU floor.',
    today: 'LFM3-1.7B is live today. CPU workers run at lower throughput and lower priority.',
    meter: 25,
    tone: 'limited',
  },
  entry: {
    label: 'Entry GPU',
    model: 'LFM3-1.7B',
    modelStatus: 'live',
    summary: 'A 4–7 GB GPU fits the entry tier.',
    today: 'LFM3-1.7B is live today; the GPU adds headroom over the CPU floor.',
    meter: 40,
    tone: 'eligible',
  },
  standard: {
    label: 'Standard GPU',
    model: 'Qwen3-8B',
    modelStatus: 'planned',
    summary: 'An 8–11 GB GPU fits the standard tier.',
    today: 'LFM3-1.7B is live today. Qwen3-8B is planned, not callable yet.',
    meter: 60,
    tone: 'eligible',
  },
  large: {
    label: 'Large GPU',
    model: 'Qwen3-14B',
    modelStatus: 'planned',
    summary: 'A 12–19 GB GPU fits the large tier.',
    today: 'LFM3-1.7B is live today. Qwen3-14B is planned, not callable yet.',
    meter: 75,
    tone: 'eligible',
  },
  xl: {
    label: 'XL GPU',
    model: 'Qwen3-30B-A3B',
    modelStatus: 'planned',
    summary: 'A 20–23 GB GPU fits the XL tier.',
    today: 'LFM3-1.7B is live today. Qwen3-30B-A3B is planned, not callable yet.',
    meter: 88,
    tone: 'eligible',
  },
  'xl-plus': {
    label: 'XL+ GPU',
    model: 'Qwen3-32B',
    modelStatus: 'planned',
    summary: 'A 24 GB+ GPU fits the XL+ tier with headroom.',
    today: 'LFM3-1.7B is live today. Qwen3-32B is planned, not callable yet.',
    meter: 100,
    tone: 'eligible',
  },
  'below-floor': {
    label: 'Below floor',
    model: 'None yet',
    modelStatus: 'none',
    summary: 'Below 8 GB RAM, or no usable compute.',
    today: 'No catalog model fits this machine today. Smaller models are planned.',
    meter: 0,
    tone: 'muted',
  },
  phone: {
    label: 'Phone or tablet',
    model: 'None today',
    modelStatus: 'none',
    summary: 'Phones cannot run the worker app.',
    today: 'There is no mobile app and no phone contribution path today.',
    meter: 0,
    tone: 'muted',
  },
};

const TIER_ORDER: readonly Tier[] = [
  'cpu',
  'entry',
  'standard',
  'large',
  'xl',
  'xl-plus',
  'below-floor',
  'phone',
];

export function isTier(value: unknown): value is Tier {
  return typeof value === 'string' && (TIER_ORDER as readonly string[]).includes(value);
}

/**
 * Classify a machine into the versioned tier table in the public site spec.
 *
 * Phones never receive a worker tier. The 8 GB RAM floor applies before any
 * GPU tier. VRAM bands are inclusive lower bounds. When VRAM is unknown, the
 * machine falls to the CPU path if it has at least 4 cores. A GPU below 4 GB
 * is not usable for GPU inference, so it also falls to the CPU path. The
 * native worker app re-checks the machine after install and is authoritative.
 */
export function classifyTier(input: TierInput): Tier {
  if (input.mobile) return 'phone';

  if (input.ramGb !== null && input.ramGb < 8) return 'below-floor';

  const vramGb = input.vramGb;
  if (vramGb !== null && vramGb >= 4) {
    if (vramGb >= 24) return 'xl-plus';
    if (vramGb >= 20) return 'xl';
    if (vramGb >= 12) return 'large';
    if (vramGb >= 8) return 'standard';
    return 'entry';
  }

  if (input.cores >= 4) return 'cpu';
  return 'below-floor';
}
