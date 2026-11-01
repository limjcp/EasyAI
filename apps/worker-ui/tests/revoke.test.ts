import { describe, expect, it, vi } from 'vitest';

/**
 * Revoke is terminal and destructive, so the UI must do exactly one thing:
 * ask the core to revoke (the core owns the revoke → wipe → stop order) and
 * surface a failure instead of claiming success. These tests are hermetic:
 * the Tauri invoke bridge is replaced with a recording stub.
 */

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({ invoke }));

import { WorkerController } from '../src/controller';

const DOWN_STATUS = {
  state: 'DOWN',
  jobsCompleted: 0,
  tokensProduced: 0,
  uptimeMs: 0,
  restarts: 0,
};

function makeController(notices: Array<{ kind: string; message: string }>) {
  return new WorkerController({
    dataDir: 'C:\\Users\\vol\\AppData\\Roaming\\EasyAI',
    initialPolicy: null,
    controlPlaneUrl: 'http://localhost:3000',
    notify: (kind, message): void => {
      notices.push({ kind, message });
    },
  });
}

describe('controller.revoke', () => {
  it('calls the core revoke command before refreshing the status', async () => {
    const calls: string[] = [];
    invoke.mockImplementation(async (command: string) => {
      calls.push(command);
      if (command === 'sidecarStatus') {
        return DOWN_STATUS;
      }
      return null;
    });
    const notices: Array<{ kind: string; message: string }> = [];

    await makeController(notices).revoke();

    expect(calls[0]).toBe('revokeWorker');
    expect(calls).toContain('sidecarStatus');
    expect(notices.some((notice) => notice.kind === 'success')).toBe(true);
  });

  it('surfaces a server failure instead of claiming success', async () => {
    invoke.mockImplementation(async (command: string) => {
      if (command === 'revokeWorker') {
        throw {
          code: 'REVOKE_FAILED',
          message: 'the worker could not revoke itself',
        };
      }
      if (command === 'sidecarStatus') {
        return DOWN_STATUS;
      }
      return null;
    });
    const notices: Array<{ kind: string; message: string }> = [];

    await expect(makeController(notices).revoke()).rejects.toMatchObject({
      code: 'REVOKE_FAILED',
      message: 'the worker could not revoke itself',
    });
    expect(notices.some((notice) => notice.kind === 'success')).toBe(false);
  });
});
