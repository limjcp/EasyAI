import { describe, expect, it } from 'vitest';
import type { StatusView, WalletSnapshot } from '../src/api';
import { buildCreditsView } from '../src/screens/credits';

/**
 * The Credits screen is a pure view model over the supervisor snapshot. These
 * tests pin the formatting, ordering, and the stopped/loading/empty states
 * without requiring the Tauri bridge or a DOM.
 */

function wallet(overrides: Partial<WalletSnapshot> = {}): WalletSnapshot {
  return {
    currency: 'credits',
    spendable: false,
    beta: true,
    balanceUnits: 0,
    todayEarnedUnits: 0,
    lifetimeEarnedUnits: 0,
    recent: [],
    ...overrides,
  };
}

function status(overrides: Partial<StatusView> = {}): StatusView {
  return {
    state: 'IDLE',
    jobsCompleted: 0,
    tokensProduced: 0,
    uptimeMs: 0,
    restarts: 0,
    ...overrides,
  };
}

describe('buildCreditsView', () => {
  it('formats a wallet into balance, totals, and recent events', () => {
    const view = buildCreditsView({
      status: {
        state: 'IDLE',
        jobsCompleted: 1,
        tokensProduced: 2,
        uptimeMs: 1000,
        restarts: 0,
        wallet: {
          currency: 'credits', spendable: false, beta: true,
          balanceUnits: 12, todayEarnedUnits: 12, lifetimeEarnedUnits: 12,
          recent: [{ id: 't1', kind: 'job_reward', amountUnits: 12, jobId: 'j1', modelKey: 'lfm3', createdAt: '2026-11-21T12:00:00.000Z' }],
        },
      },
      control: null,
      error: null,
    });
    expect(view.balance).toBe('12');
    expect(view.today).toBe('12');
    expect(view.lifetime).toBe('12');
    expect(view.recent[0]).toMatchObject({ label: 'Job reward · lfm3', amount: '+12' });
    expect(view.empty).toBe(false);
  });

  it('shows the stopped and empty states', () => {
    const stopped = buildCreditsView({ status: null, control: null, error: null });
    expect(stopped.stopped).toBe(true);
    expect(stopped.balance).toBe('—');
  });

  it('marks a running worker without a wallet as loading, not empty', () => {
    const view = buildCreditsView({
      status: status(),
      control: null,
      error: null,
    });

    expect(view.stopped).toBe(false);
    expect(view.loading).toBe(true);
    expect(view.empty).toBe(false);
    expect(view.balance).toBe('—');
  });

  it('reports an empty wallet once the first snapshot has no activity', () => {
    const view = buildCreditsView({
      status: status({ wallet: wallet() }),
      control: null,
      error: null,
    });

    expect(view.stopped).toBe(false);
    expect(view.loading).toBe(false);
    expect(view.empty).toBe(true);
    expect(view.balance).toBe('0');
    expect(view.recent).toEqual([]);
  });

  it('keeps at most ten events, newest first, and labels uptime bonuses', () => {
    const recent = Array.from({ length: 12 }, (_, index) => ({
      id: `t${String(index)}`,
      kind: 'uptime_bonus' as const,
      amountUnits: index + 1,
      createdAt: `2026-11-21T${String(23 - index).padStart(2, '0')}:00:00.000Z`,
    }));

    const view = buildCreditsView({
      status: status({ wallet: wallet({ recent }) }),
      control: null,
      error: null,
    });

    expect(view.recent).toHaveLength(10);
    expect(view.recent[0]?.id).toBe('t0');
    expect(view.recent[0]?.label).toBe('Availability bonus');
    expect(view.recent[0]?.amount).toBe('+1');
    expect(view.recent.at(-1)?.id).toBe('t9');
  });

  it('passes the status read error through for the screen', () => {
    const view = buildCreditsView({
      status: null,
      control: null,
      error: 'Could not read the worker status: boom',
    });

    expect(view.error).toBe('Could not read the worker status: boom');
    expect(view.stopped).toBe(true);
  });
});
