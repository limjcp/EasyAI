import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { SHUTDOWN_LINE, installStdinControl } from '../src/control.js';

/**
 * Desktop-core stdin control tests (native worker app, Task 4).
 *
 * The core's pause/kill path writes one line; only that exact line may abort
 * the loop, and detaching must leave stdin untouched.
 */

class RecordingLogger {
  readonly messages: string[] = [];
  info(message: string): void {
    this.messages.push(message);
  }
}

describe('installStdinControl', () => {
  it('aborts on the shutdown line', () => {
    const input = new PassThrough();
    const controller = new AbortController();
    const logger = new RecordingLogger();
    const detach = installStdinControl(controller, logger, input);

    input.write(`${SHUTDOWN_LINE}\n`);

    expect(controller.signal.aborted).toBe(true);
    expect(logger.messages.join(' ')).toMatch(/shutdown requested/);
    detach();
  });

  it('ignores other lines and case/whitespace variants of real commands', () => {
    const input = new PassThrough();
    const controller = new AbortController();
    const detach = installStdinControl(controller, new RecordingLogger(), input);

    input.write('keep-alive\nshut down\nshutdown-now\n');

    expect(controller.signal.aborted).toBe(false);
    detach();
  });

  it('accepts a split line and CRLF', () => {
    const input = new PassThrough();
    const controller = new AbortController();
    const detach = installStdinControl(controller, new RecordingLogger(), input);

    input.write('SHUT');
    expect(controller.signal.aborted).toBe(false);
    input.write('DOWN\r\n');

    expect(controller.signal.aborted).toBe(true);
    detach();
  });

  it('stops listening after detach', () => {
    const input = new PassThrough();
    const controller = new AbortController();
    const detach = installStdinControl(controller, new RecordingLogger(), input);

    detach();
    input.write(`${SHUTDOWN_LINE}\n`);

    expect(controller.signal.aborted).toBe(false);
  });
});
