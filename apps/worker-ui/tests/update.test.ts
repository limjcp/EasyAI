import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

// The controller talks to the Tauri bridge only on user actions; stub it so
// the version constant stays importable in the Node test environment.
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => undefined }));

import {
  canInstall,
  isMacPlatform,
  reduceUpdate,
  runUpdateFlow,
  shouldAutoResume,
  type UpdateEvent,
  type UpdateLike,
  type UpdateViewState,
} from '../src/screens/update';
import { APP_VERSION } from '../src/controller';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

const AVAILABLE: UpdateViewState = {
  phase: 'available',
  version: '0.1.1',
  notes: 'Wallet recovery codes and one-click macOS setup.',
  checking: false,
};

/** Fake updater `Update` whose download reports a tiny progress sequence. */
function updateDouble(overrides: Partial<UpdateLike> = {}): UpdateLike {
  return {
    version: '0.1.1',
    body: 'Wallet recovery codes and one-click macOS setup.',
    async download(onEvent) {
      onEvent?.({ event: 'Started', data: { contentLength: 200 } });
      onEvent?.({ event: 'Progress', data: { chunkLength: 50 } });
      onEvent?.({ event: 'Progress', data: { chunkLength: 150 } });
      onEvent?.({ event: 'Finished' });
    },
    async install() {},
    ...overrides,
  };
}

describe('reduceUpdate', () => {
  it('offers a found update and Later dismisses it for this session', () => {
    const found = reduceUpdate(
      { phase: 'idle', checking: false },
      {
        type: 'found',
        version: '0.1.1',
        notes: 'Wallet recovery codes and one-click macOS setup.',
      },
    );
    expect(found).toEqual({
      phase: 'available',
      version: '0.1.1',
      notes: 'Wallet recovery codes and one-click macOS setup.',
      checking: false,
    });

    const dismissed = reduceUpdate(found, { type: 'dismiss' });
    expect(dismissed).toEqual({ phase: 'idle', checking: false });
    expect(dismissed.version).toBeUndefined();
    expect(dismissed.notes).toBeUndefined();
  });

  it('clamps download progress to 0-100 and keeps the version', () => {
    const high = reduceUpdate(AVAILABLE, { type: 'download', percent: 140 });
    expect(high.phase).toBe('downloading');
    expect(high.percent).toBe(100);
    expect(high.version).toBe('0.1.1');

    const low = reduceUpdate(AVAILABLE, { type: 'download', percent: -5 });
    expect(low.phase).toBe('downloading');
    expect(low.percent).toBe(0);
    expect(low.version).toBe('0.1.1');
  });

  it('returns to available when install is refused for a busy worker', () => {
    const installing = reduceUpdate(AVAILABLE, { type: 'installing' });
    expect(installing.phase).toBe('installing');
    expect(installing.percent).toBe(100);

    const refused = reduceUpdate(installing, {
      type: 'fail',
      message: 'Finish the current job before updating.',
      keepAvailable: true,
    });
    expect(refused.phase).toBe('available');
    expect(refused.version).toBe('0.1.1');
    expect(refused.message).toBe('Finish the current job before updating.');
    expect(refused.checking).toBe(false);
  });

  it('enters the error phase for other failures', () => {
    const failed = reduceUpdate(
      { ...AVAILABLE, phase: 'downloading', percent: 40 },
      { type: 'fail', message: 'The download was interrupted.' },
    );
    expect(failed.phase).toBe('error');
    expect(failed.version).toBe('0.1.1');
    expect(failed.message).toBe('The download was interrupted.');
    expect(failed.checking).toBe(false);
  });

  it('tracks the manual-check busy flag without changing the phase', () => {
    const checking = reduceUpdate(AVAILABLE, { type: 'checking', value: true });
    expect(checking.checking).toBe(true);
    expect(checking.phase).toBe('available');
    const done = reduceUpdate(checking, { type: 'checking', value: false });
    expect(done.checking).toBe(false);
  });
});

describe('canInstall', () => {
  it('blocks the UI affordance only for busy worker states', () => {
    expect(canInstall('RESERVED')).toBe(false);
    expect(canInstall('LOADING')).toBe(false);
    expect(canInstall('EXECUTING')).toBe(false);
    expect(canInstall('STARTING')).toBe(false);
    expect(canInstall('IDLE')).toBe(true);
    expect(canInstall('DOWN')).toBe(true);
    expect(canInstall('PAUSED')).toBe(true);
    expect(canInstall('ERROR')).toBe(true);
    expect(canInstall(undefined)).toBe(true);
  });
});

describe('runUpdateFlow', () => {
  it('downloads, re-checks the worker, then installs — in that order', async () => {
    const order: string[] = [];
    const events: UpdateEvent[] = [];
    const update = updateDouble({
      async download(onEvent) {
        order.push('download');
        onEvent?.({
          event: 'Started',
          data: { contentLength: 200 },
        });
        onEvent?.({ event: 'Finished' });
      },
      async install() {
        order.push('install');
      },
    });

    await runUpdateFlow(
      update,
      (event) => {
        events.push(event);
        if (event.type === 'installing') {
          order.push('installing');
        }
      },
      {
        prepareForUpdate: async () => {
          order.push('prepare');
          return { wasRunning: true };
        },
        relaunch: async () => {
          order.push('relaunch');
        },
        mac: true,
      },
    );

    expect(order).toEqual([
      'download',
      'prepare',
      'installing',
      'install',
      'relaunch',
    ]);
    expect(events.some((event) => event.type === 'download')).toBe(true);
    expect(events.some((event) => event.type === 'fail')).toBe(false);
  });

  it('refuses install when the worker became busy during the download', async () => {
    const install = vi.fn(async () => {});
    const relaunch = vi.fn(async () => {});
    const events: UpdateEvent[] = [];

    await runUpdateFlow(
      updateDouble({ install }),
      (event) => events.push(event),
      {
        prepareForUpdate: async () => {
          throw {
            code: 'UPDATE_BUSY',
            message: 'Finish the current job before updating.',
          };
        },
        relaunch,
        mac: true,
      },
    );

    expect(install).not.toHaveBeenCalled();
    expect(relaunch).not.toHaveBeenCalled();
    const last = events.at(-1);
    expect(last).toEqual({
      type: 'fail',
      message: 'Finish the current job before updating.',
      keepAvailable: true,
    });

    const next = reduceUpdate(
      { phase: 'installing', version: '0.1.1', checking: false },
      last as UpdateEvent,
    );
    expect(next.phase).toBe('available');
    expect(next.message).toBe('Finish the current job before updating.');
  });

  it('relaunches after install only on macOS', async () => {
    const macRelaunch = vi.fn(async () => {});
    await runUpdateFlow(updateDouble(), () => {}, {
      prepareForUpdate: async () => ({ wasRunning: true }),
      relaunch: macRelaunch,
      mac: true,
    });
    expect(macRelaunch).toHaveBeenCalledTimes(1);

    const windowsRelaunch = vi.fn(async () => {});
    const events: UpdateEvent[] = [];
    await runUpdateFlow(
      updateDouble(),
      (event) => events.push(event),
      {
        prepareForUpdate: async () => ({ wasRunning: true }),
        relaunch: windowsRelaunch,
        mac: false,
      },
    );
    expect(windowsRelaunch).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === 'fail')).toBe(false);
  });

  it('treats a Windows install that resolves as terminal (no relaunch)', async () => {
    let state: UpdateViewState = AVAILABLE;
    await runUpdateFlow(
      updateDouble(),
      (event) => {
        state = reduceUpdate(state, event);
      },
      {
        prepareForUpdate: async () => ({ wasRunning: true }),
        relaunch: vi.fn(async () => {}),
        mac: false,
      },
    );
    expect(state.phase).toBe('installing');
    expect(state.percent).toBe(100);
    expect(state.message).toBeUndefined();
  });

  it('reports a failed download honestly so the user can retry', async () => {
    const events: UpdateEvent[] = [];
    await runUpdateFlow(
      updateDouble({
        async download() {
          throw new Error('The update server is unreachable.');
        },
      }),
      (event) => events.push(event),
      {
        prepareForUpdate: async () => ({ wasRunning: true }),
        relaunch: async () => {},
        mac: true,
      },
    );

    expect(events.at(-1)).toEqual({
      type: 'fail',
      message: 'The update server is unreachable.',
    });
    const next = reduceUpdate(AVAILABLE, events.at(-1) as UpdateEvent);
    expect(next.phase).toBe('error');
    expect(next.message).toBe('The update server is unreachable.');
  });

  it('reports a failed install honestly instead of pretending success', async () => {
    const events: UpdateEvent[] = [];
    await runUpdateFlow(
      updateDouble({
        async install() {
          throw new Error('Signature verification failed.');
        },
      }),
      (event) => events.push(event),
      {
        prepareForUpdate: async () => ({ wasRunning: true }),
        relaunch: async () => {},
        mac: false,
      },
    );

    // No recovery hook wired: the worker was stopped for the install and the
    // marker (written before the kill) resumes it on the next launch.
    expect(events.at(-1)).toEqual({
      type: 'fail',
      message:
        'Signature verification failed. The worker was stopped for this update and will resume on next launch if policy allows.',
    });
  });

  it('restarts the worker after a failed install when recovery succeeds', async () => {
    const resumeAfterFailedInstall = vi.fn(async () => true);
    const events: UpdateEvent[] = [];
    await runUpdateFlow(
      updateDouble({
        async install() {
          throw new Error('Signature verification failed.');
        },
      }),
      (event) => events.push(event),
      {
        prepareForUpdate: async () => ({ wasRunning: true }),
        resumeAfterFailedInstall,
        relaunch: async () => {},
        mac: false,
      },
    );

    expect(resumeAfterFailedInstall).toHaveBeenCalledTimes(1);
    expect(resumeAfterFailedInstall).toHaveBeenCalledWith(true);
    const last = events.at(-1);
    expect(last?.type).toBe('fail');
    if (last?.type === 'fail') {
      expect(last.message).toContain('Signature verification failed.');
      expect(last.message).toContain('The worker was restarted.');
    }
  });

  it('reports next-launch resume when recovery does not restart the worker', async () => {
    for (const resumeAfterFailedInstall of [
      vi.fn(async () => false),
      vi.fn(async () => {
        throw new Error('restart failed');
      }),
    ]) {
      const events: UpdateEvent[] = [];
      await runUpdateFlow(
        updateDouble({
          async install() {
            throw new Error('Signature verification failed.');
          },
        }),
        (event) => events.push(event),
        {
          prepareForUpdate: async () => ({ wasRunning: true }),
          resumeAfterFailedInstall,
          relaunch: async () => {},
          mac: false,
        },
      );

      expect(resumeAfterFailedInstall).toHaveBeenCalledTimes(1);
      expect(resumeAfterFailedInstall).toHaveBeenCalledWith(true);
      const last = events.at(-1);
      expect(last?.type).toBe('fail');
      if (last?.type === 'fail') {
        expect(last.message).toContain('will resume on next launch');
      }
    }
  });

  it('does not attempt recovery when the worker was not running', async () => {
    const resumeAfterFailedInstall = vi.fn(async () => true);
    const events: UpdateEvent[] = [];
    await runUpdateFlow(
      updateDouble({
        async install() {
          throw new Error('Signature verification failed.');
        },
      }),
      (event) => events.push(event),
      {
        prepareForUpdate: async () => ({ wasRunning: false }),
        resumeAfterFailedInstall,
        relaunch: async () => {},
        mac: false,
      },
    );

    expect(resumeAfterFailedInstall).not.toHaveBeenCalled();
    expect(events.at(-1)).toEqual({
      type: 'fail',
      message: 'Signature verification failed.',
    });
  });

  it('attempts recovery when prepare could not stop the worker cleanly', async () => {
    const install = vi.fn(async () => {});
    const resumeAfterFailedInstall = vi.fn(async () => true);
    const events: UpdateEvent[] = [];
    await runUpdateFlow(
      updateDouble({ install }),
      (event) => events.push(event),
      {
        prepareForUpdate: async () => {
          throw {
            code: 'UPDATE_STOP_FAILED',
            message: 'The worker could not be stopped cleanly for this update.',
          };
        },
        resumeAfterFailedInstall,
        relaunch: async () => {},
        mac: false,
      },
    );

    expect(install).not.toHaveBeenCalled();
    expect(resumeAfterFailedInstall).toHaveBeenCalledTimes(1);
    expect(resumeAfterFailedInstall).toHaveBeenCalledWith(true);
    expect(events.at(-1)).toEqual({
      type: 'fail',
      message: 'The worker could not be stopped cleanly for this update.',
    });
  });
});

describe('isMacPlatform', () => {
  it('recognizes darwin targets and macOS user agents', () => {
    expect(isMacPlatform('darwin-aarch64')).toBe(true);
    expect(
      isMacPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)'),
    ).toBe(true);
    expect(isMacPlatform('windows-x86_64')).toBe(false);
    expect(isMacPlatform('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe(
      false,
    );
  });
});

describe('shouldAutoResume', () => {
  it('requires a consumed resume marker and an enabled saved policy', () => {
    expect(shouldAutoResume(true, true)).toBe(true);
    expect(shouldAutoResume(true, false)).toBe(false);
    expect(shouldAutoResume(true, undefined)).toBe(false);
    expect(shouldAutoResume(true, null)).toBe(false);
    expect(shouldAutoResume(false, true)).toBe(false);
  });
});

describe('app version', () => {
  it('reports 0.1.1 so the updater offers the release over itself', () => {
    expect(APP_VERSION).toBe('0.1.1');
  });
});

describe('update markup', () => {
  it('ships a hidden update banner and a manual check button', () => {
    expect(html).toMatch(/<section\s+id="update-banner"[^>]*\bhidden\b/);
    expect(html).toContain('id="update-version"');
    expect(html).toContain('id="update-notes"');
    expect(html).toContain('id="update-progress"');
    expect(html).toContain('id="update-now"');
    expect(html).toContain('id="update-later"');
    expect(html).toContain('id="update-check"');
    expect(html).toContain('id="update-check-status"');
    expect(html).toContain('Check for updates');
  });
});
