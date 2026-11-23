import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkerClient } from '../src/client.js';
import { loadConfig } from '../src/config.js';
import {
  RECOVERY_CODE_FILE_NAME,
  REFRESH_TOKEN_FILE_NAME,
  establishSession,
  readStoredRecoveryCode,
  readStoredRefreshToken,
  recoveryCodePath,
  refreshTokenPath,
  refreshTokenWriter,
  writeStoredRecoveryCode,
  writeStoredRefreshToken,
} from '../src/session.js';

/**
 * R-1 repair: a token-less sidecar restart must exchange the persisted refresh
 * token (next to the device key, 0600) for a session instead of demanding
 * `ENROLL_TOKEN` again. The enroll path itself is unchanged.
 */

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'easyai-session-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function fakeFetch(
  handler: (call: FetchCall) => Response | Promise<Response>,
): { fetch: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const call: FetchCall = {
        url: String(input),
        method: init?.method ?? 'GET',
        headers: { ...((init?.headers as Record<string, string>) ?? {}) },
        body:
          typeof init?.body === 'string' && init.body.length > 0
            ? JSON.parse(init.body)
            : undefined,
      };
      calls.push(call);
      return handler(call);
    },
  );
  return { fetch: fetchImpl as unknown as typeof fetch, calls };
}

describe('refresh token file', () => {
  it('lives next to the device key inside the app data directory', async () => {
    const dir = await tempDir();
    const storePath = refreshTokenPath(path.join(dir, 'device-key.json'));
    expect(storePath).toBe(path.join(dir, REFRESH_TOKEN_FILE_NAME));
  });

  it('round-trips one token and is owner-only where the OS supports modes', async () => {
    const dir = await tempDir();
    const storePath = refreshTokenPath(path.join(dir, 'device-key.json'));

    await writeStoredRefreshToken(storePath, 'refresh-1');

    expect((await readFile(storePath, 'utf8')).trim()).toBe('refresh-1');
    if (process.platform !== 'win32') {
      const mode = (await stat(storePath)).mode & 0o777;
      expect(mode).toBe(0o600);
    }
  });

  it('reads a missing file as no saved session', async () => {
    const dir = await tempDir();
    await expect(
      readStoredRefreshToken(path.join(dir, REFRESH_TOKEN_FILE_NAME)),
    ).resolves.toBeNull();
  });

  it('rejects empty or oversized values rather than writing a broken session', async () => {
    const dir = await tempDir();
    const storePath = path.join(dir, REFRESH_TOKEN_FILE_NAME);
    await expect(writeStoredRefreshToken(storePath, '   ')).rejects.toThrow(
      /token/i,
    );
    await expect(
      writeStoredRefreshToken(storePath, 'x'.repeat(5000)),
    ).rejects.toThrow(/token/i);
  });

  it('treats an empty stored file as malformed with an actionable message', async () => {
    const dir = await tempDir();
    const storePath = path.join(dir, REFRESH_TOKEN_FILE_NAME);
    await writeFile(storePath, '   \n', 'utf8');
    await expect(readStoredRefreshToken(storePath)).rejects.toThrow(
      /enroll this device again/i,
    );
  });
});

describe('recovery code file', () => {
  it('lives next to the refresh token and round-trips one code', async () => {
    const dir = await tempDir();
    const storePath = recoveryCodePath(path.join(dir, 'device-key.json'));
    expect(storePath).toBe(path.join(dir, RECOVERY_CODE_FILE_NAME));

    await writeStoredRecoveryCode(storePath, 'krc_abc123');
    expect((await readFile(storePath, 'utf8')).trim()).toBe('krc_abc123');
    await expect(readStoredRecoveryCode(storePath)).resolves.toBe('krc_abc123');
    if (process.platform !== 'win32') {
      const mode = (await stat(storePath)).mode & 0o777;
      expect(mode).toBe(0o600);
    }
  });

  it('reads a missing code as none and rejects empty values', async () => {
    const dir = await tempDir();
    const storePath = recoveryCodePath(path.join(dir, 'device-key.json'));
    await expect(readStoredRecoveryCode(storePath)).resolves.toBeNull();
    await expect(writeStoredRecoveryCode(storePath, '   ')).rejects.toThrow(
      /recovery code/i,
    );
  });
});

describe('establishSession', () => {
  it('enrolls when ENROLL_TOKEN is present and persists the refresh token', async () => {
    const dir = await tempDir();
    const config = loadConfig({
      ENROLL_TOKEN: 'seed-enroll-local',
      DEVICE_KEY_PATH: path.join(dir, 'device-key.json'),
      CONTROL_PLANE_URL: 'http://127.0.0.1:1',
    });
    const { fetch, calls } = fakeFetch(() =>
      jsonResponse(
        {
          workerId: 'worker-1',
          sessionToken: 'session-1',
          refreshToken: 'refresh-1',
        },
        201,
      ),
    );
    // No persistence hook here: `establishSession` itself must save the
    // first refresh token, or a token-less restart could never work.
    const client = new WorkerClient(config, { fetch });

    await expect(establishSession({ config, client })).resolves.toEqual({
      mode: 'enrolled',
      workerId: 'worker-1',
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://127.0.0.1:1/v1/worker/register');
    expect(calls[0]!.body).toMatchObject({
      protocolVersion: '1.0',
      enrollToken: 'seed-enroll-local',
    });

    const stored = await readFile(
      refreshTokenPath(config.deviceKeyPath),
      'utf8',
    );
    expect(stored.trim()).toBe('refresh-1');
    expect(stored).not.toContain('seed-enroll-local');
  });

  it('recovers an existing wallet, persists the session, and keeps the code', async () => {
    const dir = await tempDir();
    const config = loadConfig({
      RECOVERY_CODE: 'krc_recoverme',
      DEVICE_KEY_PATH: path.join(dir, 'device-key.json'),
      CONTROL_PLANE_URL: 'http://127.0.0.1:1',
    });
    const { fetch, calls } = fakeFetch(() =>
      jsonResponse(
        {
          workerId: 'worker-old',
          sessionToken: 'session-recovered',
          refreshToken: 'refresh-recovered',
        },
        200,
      ),
    );
    const client = new WorkerClient(config, { fetch });

    await expect(establishSession({ config, client })).resolves.toEqual({
      mode: 'recovered',
      workerId: 'worker-old',
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://127.0.0.1:1/v1/worker/recover');
    expect(calls[0]!.body).toMatchObject({
      protocolVersion: '1.0',
      recoveryCode: 'krc_recoverme',
    });
    expect(
      await readStoredRefreshToken(refreshTokenPath(config.deviceKeyPath)),
    ).toBe('refresh-recovered');
    await expect(
      readStoredRecoveryCode(recoveryCodePath(config.deviceKeyPath)),
    ).resolves.toBe('krc_recoverme');
    expect(await readStoredRefreshToken(refreshTokenPath(config.deviceKeyPath))).not.toContain(
      'krc_recoverme',
    );
  });

  it('saves the recovery code returned by a fresh enrollment', async () => {
    const dir = await tempDir();
    const config = loadConfig({
      ENROLL_TOKEN: 'seed-enroll-local',
      DEVICE_KEY_PATH: path.join(dir, 'device-key.json'),
      CONTROL_PLANE_URL: 'http://127.0.0.1:1',
    });
    const { fetch } = fakeFetch(() =>
      jsonResponse(
        {
          workerId: 'worker-1',
          sessionToken: 'session-1',
          refreshToken: 'refresh-1',
          recoveryCode: 'krc_newcode',
        },
        201,
      ),
    );
    const client = new WorkerClient(config, { fetch });

    await expect(establishSession({ config, client })).resolves.toEqual({
      mode: 'enrolled',
      workerId: 'worker-1',
    });

    await expect(
      readStoredRecoveryCode(recoveryCodePath(config.deviceKeyPath)),
    ).resolves.toBe('krc_newcode');
  });

  it('auto-recovers from a saved recovery code after the live credentials are gone', async () => {
    const dir = await tempDir();
    const config = loadConfig({
      DEVICE_KEY_PATH: path.join(dir, 'device-key.json'),
      CONTROL_PLANE_URL: 'http://127.0.0.1:1',
    });
    await writeStoredRecoveryCode(
      recoveryCodePath(config.deviceKeyPath),
      'krc_survived',
    );
    const { fetch, calls } = fakeFetch(() =>
      jsonResponse({
        workerId: 'worker-old',
        sessionToken: 'session-recovered',
        refreshToken: 'refresh-recovered',
      }),
    );
    const client = new WorkerClient(config, { fetch });

    await expect(establishSession({ config, client })).resolves.toEqual({
      mode: 'recovered',
      workerId: 'worker-old',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://127.0.0.1:1/v1/worker/recover');
    expect(calls[0]!.body).toMatchObject({ recoveryCode: 'krc_survived' });
    expect(
      await readStoredRefreshToken(refreshTokenPath(config.deviceKeyPath)),
    ).toBe('refresh-recovered');
  });

  it('re-authenticates with the stored refresh token when ENROLL_TOKEN is absent', async () => {
    const dir = await tempDir();
    const config = loadConfig({
      DEVICE_KEY_PATH: path.join(dir, 'device-key.json'),
      CONTROL_PLANE_URL: 'http://127.0.0.1:1',
    });
    expect(config.enrollToken).toBeUndefined();
    await writeStoredRefreshToken(
      refreshTokenPath(config.deviceKeyPath),
      'refresh-0',
    );

    let refreshes = 0;
    let heartbeats = 0;
    const { fetch, calls } = fakeFetch((call) => {
      if (call.url.endsWith('/session/refresh')) {
        refreshes += 1;
        return jsonResponse({
          sessionToken: `session-${refreshes}`,
          refreshToken: `refresh-${refreshes}`,
        });
      }
      if (call.url.endsWith('/heartbeat')) {
        heartbeats += 1;
        if (heartbeats === 1) {
          return jsonResponse({ error: { code: 'UNAUTHORIZED' } }, 401);
        }
        return jsonResponse({
          ok: true,
          workerId: 'worker-1',
          sessionId: 'session-row',
          heartbeatTtlSeconds: 30,
        });
      }
      throw new Error(`unexpected request: ${call.url}`);
    });
    const client = new WorkerClient(config, {
      fetch,
      onRefreshToken: refreshTokenWriter(config.deviceKeyPath),
    });

    await expect(establishSession({ config, client })).resolves.toEqual({
      mode: 'resumed',
    });

    // One refresh exchange, no register call, and no enroll token anywhere.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://127.0.0.1:1/v1/worker/session/refresh');
    expect(calls[0]!.body).toEqual({ refreshToken: 'refresh-0' });
    expect(calls.some((call) => call.url.endsWith('/register'))).toBe(false);
    expect(JSON.stringify(calls)).not.toContain('ENROLL_TOKEN');
    expect(JSON.stringify(calls)).not.toContain('seed-enroll');

    // The rotation landed on disk before the next start can read it.
    expect(
      await readStoredRefreshToken(refreshTokenPath(config.deviceKeyPath)),
    ).toBe('refresh-1');

    await client.heartbeat({
      availableRamMb: 1024,
      availableVramMb: 0,
      gpuUtilization: 0,
      temperatureC: 0,
    });

    // A later 401 refresh also persists its rotated token.
    expect(refreshes).toBe(2);
    expect(
      await readStoredRefreshToken(refreshTokenPath(config.deviceKeyPath)),
    ).toBe('refresh-2');
    const heartbeatCalls = calls.filter((call) =>
      call.url.endsWith('/heartbeat'),
    );
    expect(heartbeatCalls[0]!.headers.authorization).toBe('Bearer session-1');
    expect(heartbeatCalls[1]!.headers.authorization).toBe('Bearer session-2');
  });

  it('fails clearly and makes no request when neither credential exists', async () => {
    const dir = await tempDir();
    const config = loadConfig({
      DEVICE_KEY_PATH: path.join(dir, 'device-key.json'),
      CONTROL_PLANE_URL: 'http://127.0.0.1:1',
    });
    const { fetch, calls } = fakeFetch(() => {
      throw new Error('no request expected');
    });
    const client = new WorkerClient(config, { fetch });

    await expect(establishSession({ config, client })).rejects.toThrow(
      /ENROLL_TOKEN or RECOVERY_CODE is required for the first run/i,
    );
    await expect(establishSession({ config, client })).rejects.toThrow(
      /KONX Worker app/,
    );
    await expect(establishSession({ config, client })).rejects.not.toThrow(
      /EasyAI/,
    );
    expect(calls).toHaveLength(0);
  });

  it('turns a rejected stored session into an actionable re-enroll message', async () => {
    const dir = await tempDir();
    const config = loadConfig({
      DEVICE_KEY_PATH: path.join(dir, 'device-key.json'),
      CONTROL_PLANE_URL: 'http://127.0.0.1:1',
    });
    await writeStoredRefreshToken(
      refreshTokenPath(config.deviceKeyPath),
      'refresh-dead',
    );
    const { fetch } = fakeFetch(() =>
      jsonResponse({ error: { code: 'UNAUTHORIZED' } }, 401),
    );
    const client = new WorkerClient(config, { fetch });

    await expect(establishSession({ config, client })).rejects.toThrow(
      /new enrollment token/i,
    );
    await expect(establishSession({ config, client })).rejects.toThrow(
      /KONX Worker app/,
    );
    await expect(establishSession({ config, client })).rejects.not.toThrow(
      /EasyAI/,
    );
  });
});

describe('loadConfig without ENROLL_TOKEN', () => {
  it('loads for a token-less restart and leaves the enroll token unset', () => {
    const config = loadConfig({ BACKEND: 'canned' });
    expect(config.enrollToken).toBeUndefined();
    expect(config.backend).toBe('canned');
  });
});
