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

  it('shows the stopped state when the supervisor has no status snapshot', () => {
    const stopped = buildCreditsView({ status: null, control: null, error: null });
    expect(stopped.stopped).toBe(true);
    expect(stopped.loading).toBe(false);
    expect(stopped.empty).toBe(false);
    expect(stopped.noRecentActivity).toBe(false);
    expect(stopped.balance).toBe('—');
    expect(stopped.today).toBe('—');
    expect(stopped.lifetime).toBe('—');
    expect(stopped.recent).toEqual([]);
  });

  it.each(['DOWN', 'PAUSED', 'ERROR'])(
    'treats a %s status with no wallet as stopped, not loading',
    (state) => {
      const view = buildCreditsView({
        status: status({ state }),
        control: null,
        error: null,
      });

      expect(view.stopped).toBe(true);
      expect(view.loading).toBe(false);
      expect(view.empty).toBe(false);
      expect(view.balance).toBe('—');
    },
  );

  it('marks a live worker without a wallet as loading, not empty', () => {
    const view = buildCreditsView({
      status: status({ state: 'IDLE' }),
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
    expect(view.noRecentActivity).toBe(false);
    expect(view.balance).toBe('0');
    expect(view.recent).toEqual([]);
  });

  it('does not call a positive balance with no visible history empty', () => {
    const view = buildCreditsView({
      status: status({
        wallet: wallet({
          balanceUnits: 5,
          lifetimeEarnedUnits: 5,
        }),
      }),
      control: null,
      error: null,
    });

    expect(view.balance).toBe('5');
    expect(view.recent).toEqual([]);
    expect(view.empty).toBe(false);
    expect(view.noRecentActivity).toBe(true);
  });

  it('keeps at most ten events, newest first, and labels uptime bonuses', () => {
    // Deliberately oldest-first so the newest-first assertion would fail if the
    // view model stopped sorting.
    const recent = Array.from({ length: 12 }, (_, index) => ({
      id: `t${String(index)}`,
      kind: 'uptime_bonus' as const,
      amountUnits: index + 1,
      createdAt: `2026-11-21T${String(index).padStart(2, '0')}:00:00.000Z`,
    }));

    const view = buildCreditsView({
      status: status({ wallet: wallet({ recent }) }),
      control: null,
      error: null,
    });

    expect(view.recent).toHaveLength(10);
    expect(view.recent.map((event) => event.id)).toEqual([
      't11',
      't10',
      't9',
      't8',
      't7',
      't6',
      't5',
      't4',
      't3',
      't2',
    ]);
    expect(view.recent[0]).toMatchObject({
      label: 'Availability bonus',
      amount: '+12',
    });
    expect(view.recent.at(-1)?.id).toBe('t2');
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
