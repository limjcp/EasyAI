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

  it('is null after a successful migration', () => {
    expect(migrationNotice(status({ legacyFallback: false }))).toBeNull();
  });
});
