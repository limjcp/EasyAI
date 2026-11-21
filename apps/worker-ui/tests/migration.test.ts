import { describe, expect, it } from 'vitest';
import { migrationNotice, type DataDirStatus } from '../src/migration';

function status(overrides: Partial<DataDirStatus>): DataDirStatus {
  return {
    path: 'C:\\Users\\vol\\AppData\\Roaming\\KONX',
    legacyFallback: false,
    warning: null,
    ...overrides,
  };
}

describe('migrationNotice', () => {
  it('explains the legacy fallback and keeps EasyAI installed', () => {
    const notice = migrationNotice(
      status({
        legacyFallback: true,
        warning: 'copy failed',
      }),
    );

    expect(notice).toContain('could not copy your EasyAI wallet');
    expect(notice).toContain('still in use');
    expect(notice).toContain('do not uninstall EasyAI Worker');
  });

  it('surfaces the resolver warning with the legacy path and retry text', () => {
    const warning =
      'KONX could not copy the EasyAI wallet from C:\\Users\\vol\\AppData\\Roaming\\EasyAI (access denied). The existing wallet in the EasyAI folder is still in use, so do not uninstall EasyAI Worker until the copy succeeds. Close EasyAI Worker and restart KONX to retry.';
    const notice = migrationNotice(status({ legacyFallback: true, warning }));

    expect(notice).toContain('C:\\Users\\vol\\AppData\\Roaming\\EasyAI');
    expect(notice).toContain('Close EasyAI Worker and restart KONX to retry');
  });

  it('adds the retry instruction when the resolver warning is empty', () => {
    const notice = migrationNotice(status({ legacyFallback: true, warning: null }));

    expect(notice).toContain('Close EasyAI Worker and restart KONX to retry');
  });

  it('is null after a successful migration', () => {
    expect(migrationNotice(status({ legacyFallback: false }))).toBeNull();
  });
});
