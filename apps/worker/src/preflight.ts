/**
 * Prerequisite checks for the sidecar entrypoint (native worker app, Task 4).
 *
 * A worker launched by the desktop app must fail with a sentence a volunteer
 * can act on, not a fetch stack trace. Ollama is an external prerequisite and
 * is the only backend whose absence is a user-fixable install step; checking
 * it up front keeps the failure at startup instead of on the first assignment.
 */

/** An operator-fixable missing prerequisite; message is shown verbatim. */
export class PrerequisiteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PrerequisiteError';
  }
}

/** The sentence the desktop core and CLI both surface for a dead Ollama. */
export function ollamaPrerequisiteMessage(host: string): string {
  return `Ollama is not reachable at ${host}; install Ollama or set OLLAMA_HOST to a running instance`;
}

/**
 * Probes `GET <host>/api/tags`, which every Ollama release answers. Any
 * failure (connect, timeout, non-200) becomes the same actionable
 * `PrerequisiteError`; the underlying cause is deliberately not chained so
 * callers cannot accidentally print a stack trace instead of the message.
 */
export async function assertOllamaReachable(
  host: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 2_000;
  const base = host.trim().replace(/\/+$/, '');
  const url = `${base}/api/tags`;

  let ok = false;
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    ok = response.ok;
    // Drain/cancel the body so a keep-alive socket never outlives the probe.
    await response.body?.cancel().catch(() => {});
  } catch {
    ok = false;
  }

  if (!ok) {
    throw new PrerequisiteError(ollamaPrerequisiteMessage(base));
  }
}
