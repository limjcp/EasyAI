import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { STATE_HINT } from '../src/statusText';
import { diagnosticsFileName } from '../src/diagnostics';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

describe('KONX worker branding', () => {
  it('uses KONX in the shell and credits tab', () => {
    expect(html).toContain('<title>KONX Worker</title>');
    expect(html).toContain('id="tab-credits"');
    expect(html).toMatch(
      /<button\s+id="tab-credits"[\s\S]*?>\s*KONX\s*<\/button>/,
    );
    expect(html).toContain('KONX credits');
    expect(html).not.toContain('EasyAI Worker');
  });

  it('points status and footer copy at the KONX tab and data folder', () => {
    expect(html).toContain('Earned credits are on the KONX tab.');
    expect(html).not.toContain('Credits tab');
    expect(html).toContain('KONX data folder:');
  });

  it('uses KONX in status and diagnostics copy', () => {
    expect(STATE_HINT.IDLE).toContain('KONX');
    expect(STATE_HINT.IDLE).not.toContain('EasyAI');
    expect(diagnosticsFileName(new Date('2026-11-21T12:34:56.789Z'))).toMatch(/^konx-worker-diagnostics-/);
  });

  it('offers wallet recovery on Enroll and shows the saved code on Credits', () => {
    expect(html).toContain('id="enroll-restore"');
    expect(html).toContain('id="enroll-recovery-code"');
    expect(html).toContain('id="credits-recovery-code"');
    expect(html).toContain('id="credits-recovery-copy"');
    expect(html).toContain('Wallet recovery code');
    expect(html).toContain('Keep this code private');
  });
});
