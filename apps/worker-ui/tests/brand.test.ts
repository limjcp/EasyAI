import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { STATE_HINT } from '../src/statusText';
import { diagnosticsFileName } from '../src/diagnostics';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

describe('KONX worker branding', () => {
  it('uses KONX in the shell and credits tab', () => {
    expect(html).toContain('<title>KONX Worker</title>');
    expect(html).toContain('id="tab-credits"');
    expect(html).toContain('KONX credits');
    expect(html).not.toContain('EasyAI Worker');
  });

  it('uses KONX in status and diagnostics copy', () => {
    expect(STATE_HINT.IDLE).toContain('KONX');
    expect(STATE_HINT.IDLE).not.toContain('EasyAI');
    expect(diagnosticsFileName(new Date('2026-11-21T12:34:56.789Z'))).toMatch(/^konx-worker-diagnostics-/);
  });
});
