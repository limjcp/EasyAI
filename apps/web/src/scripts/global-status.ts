import type { PublicStatus } from '../lib/public-api';
import {
  effectivePublicStatus,
  subscribePublicStatus,
  type PublicStatusDisplayLevel,
} from './status';

type ChipStatus = 'live' | 'limited' | 'delayed' | 'unknown';

const CHIP_STATE: Record<
  PublicStatusDisplayLevel,
  { status: ChipStatus; label: string }
> = {
  operational: { status: 'live', label: 'Operational' },
  degraded: { status: 'limited', label: 'Degraded' },
  delayed: { status: 'delayed', label: 'Data delayed' },
  unknown: { status: 'unknown', label: 'Status unavailable' },
};

function renderChips(status: PublicStatus | null): void {
  const level = effectivePublicStatus(status);
  const state = CHIP_STATE[level];

  for (const chip of document.querySelectorAll<HTMLElement>(
    '[data-status-chip][data-global-status]',
  )) {
    chip.dataset.status = state.status;
    const label = chip.querySelector<HTMLElement>('.status-chip__label');
    if (label) label.textContent = state.label;
  }
}

/**
 * Keep the header, mobile-menu, and footer chips on the same snapshot as the
 * page-level status surfaces. `subscribePublicStatus` guarantees one request
 * per page, shared with the home panel, models chip, and `/status` page.
 */
export function startGlobalStatusChips(): () => void {
  return subscribePublicStatus(renderChips);
}
