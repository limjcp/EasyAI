/**
 * Stdout/stdin control channel for the desktop core (native worker app,
 * Task 4).
 *
 * Windows has no portable SIGTERM and a GUI parent has no console to send
 * CTRL_BREAK to, so "pause" cannot be signalled the Unix way. The core spawns
 * the sidecar with `SIDECAR_CONTROL_STDIN=1` and writes the single line
 * `shutdown` when it wants a graceful stop; the loop then aborts exactly like
 * it does for SIGINT/SIGTERM. Hard kill remains the bounded fallback.
 */

export const SIDECAR_CONTROL_ENV = 'SIDECAR_CONTROL_STDIN';
export const SHUTDOWN_LINE = 'shutdown';

export interface ControlLogger {
  info(message: string): void;
}

/**
 * Wires stdin lines to `controller.abort()`. Only the exact line `shutdown`
 * (case-insensitive, trimmed) is honoured; everything else is ignored so a
 * stray write can never stop a job. Returns a detach function.
 */
export function installStdinControl(
  controller: AbortController,
  logger: ControlLogger,
  input: NodeJS.ReadableStream = process.stdin,
): () => void {
  let buffer = '';
  let detached = false;

  const onData = (chunk: Buffer | string): void => {
    if (detached || controller.signal.aborted) {
      return;
    }
    buffer += chunk.toString();
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim().toLowerCase() === SHUTDOWN_LINE) {
        logger.info('[worker] shutdown requested by desktop core');
        controller.abort();
        return;
      }
    }
  };

  input.setEncoding?.('utf8');
  input.on('data', onData);
  // A piped stdin starts paused until something reads it.
  input.resume?.();

  return () => {
    if (detached) {
      return;
    }
    detached = true;
    input.off('data', onData);
    input.pause?.();
  };
}
