import { describe, expect, it } from 'vitest';
import {
  REDACTED,
  buildDiagnosticsBundle,
  diagnosticsFileName,
  redactText,
} from '../src/diagnostics';

/**
 * Diagnostics must be safe to attach to a support ticket: an operator token,
 * a device private key, or a bearer session token appearing anywhere in the
 * bundle is a credential leak. These tests assert absence, not shape only.
 */

const SEED = 'seed-x';

describe('buildDiagnosticsBundle', () => {
  it('strips an enroll token and every occurrence in the log tail', () => {
    const bundle = buildDiagnosticsBundle({
      profile: { app: 'EasyAI Worker', note: `token=${SEED}` },
      logTail: `[worker] boot\n[worker] enroll ${SEED}\n[worker] ready`,
      policy: { enabled: true, enrollToken: SEED },
      secrets: [SEED],
    });

    const serialized = JSON.stringify(bundle);
    expect(serialized).not.toContain(SEED);
    expect(bundle.logTail).toContain(REDACTED);
    expect(bundle.policy).toMatchObject({ enabled: true, enrollToken: REDACTED });
  });

  it('returns exactly the documented bundle keys', () => {
    const bundle = buildDiagnosticsBundle({
      profile: { app: 'EasyAI Worker' },
      logTail: 'line',
      policy: { enabled: false },
    });

    expect(Object.keys(bundle).sort()).toEqual(['logTail', 'policy', 'profile']);
    expect(bundle.profile).toEqual({ app: 'EasyAI Worker' });
    expect(bundle.logTail).toBe('line');
  });

  it('redacts secret-shaped keys even when the caller forgot the secret list', () => {
    const bundle = buildDiagnosticsBundle({
      profile: { app: 'EasyAI Worker' },
      logTail: 'no secrets here',
      policy: {
        enabled: true,
        enrollToken: SEED,
        sessionToken: 'session-abc',
        refreshToken: 'refresh-abc',
        device: { privateKeyPem: '-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----' },
      },
    });

    const serialized = JSON.stringify(bundle);
    expect(serialized).not.toContain(SEED);
    expect(serialized).not.toContain('session-abc');
    expect(serialized).not.toContain('refresh-abc');
    expect(serialized).not.toContain('BEGIN PRIVATE KEY');
  });

  it('redacts bearer tokens and PEM private key blocks in free text', () => {
    const bundle = buildDiagnosticsBundle({
      profile: { app: 'EasyAI Worker' },
      logTail: [
        'GET /status Authorization: Bearer eyJhbGciOi.abc-def_123',
        '-----BEGIN PRIVATE KEY-----',
        'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC',
        '-----END PRIVATE KEY-----',
      ].join('\n'),
      policy: null,
    });

    expect(bundle.logTail).not.toContain('eyJhbGciOi');
    expect(bundle.logTail).not.toContain('MIIEvQIBADANBgkqhkiG9w0BAQEFAASC');
    expect(bundle.logTail).toContain('Bearer [redacted]');
    expect(bundle.logTail).toContain('[redacted private key]');
  });
});

describe('redactText', () => {
  it('replaces every known secret, longest first', () => {
    expect(
      redactText('a seed-long b seed-long', ['seed-long', 'seed']),
    ).toBe(`a ${REDACTED} b ${REDACTED}`);
    expect(redactText('a seed-long b seed-long', ['seed', 'seed-long']))
      .toBe(`a ${REDACTED} b ${REDACTED}`);
  });

  it('leaves ordinary text untouched', () => {
    expect(redactText('worker is IDLE', [SEED])).toBe('worker is IDLE');
  });
});

describe('diagnosticsFileName', () => {
  it('is filesystem-safe and sortable', () => {
    expect(diagnosticsFileName(new Date('2026-11-01T12:34:56.789Z'))).toBe(
      'easyai-worker-diagnostics-2026-11-01T12-34-56-789Z.json',
    );
    expect(diagnosticsFileName(new Date('2026-11-01T12:34:56.789Z'))).not.toMatch(
      /[:\\/]/,
    );
  });
});
