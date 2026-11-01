import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  PrerequisiteError,
  assertOllamaReachable,
  ollamaPrerequisiteMessage,
} from '../src/preflight.js';

/**
 * Ollama prerequisite preflight tests (native worker app, Task 4).
 *
 * The desktop app must tell a volunteer "Ollama is not reachable" instead of
 * showing a fetch stack trace. These tests pin both directions: a reachable
 * `/api/tags` passes, every failure mode turns into the same actionable
 * `PrerequisiteError`.
 */

async function listenOnEphemeralPort(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

describe('assertOllamaReachable', () => {
  it('accepts a running Ollama-compatible endpoint', async () => {
    const seen: string[] = [];
    const ollama = await listenOnEphemeralPort((request, response) => {
      seen.push(request.url ?? '');
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ models: [] }));
    });

    try {
      await expect(
        assertOllamaReachable(`http://127.0.0.1:${ollama.port}`),
      ).resolves.toBeUndefined();
      expect(seen).toEqual(['/api/tags']);
    } finally {
      await ollama.close();
    }
  });

  it('names Ollama when the port is closed', async () => {
    const probe = await listenOnEphemeralPort((_request, response) => {
      response.writeHead(200);
      response.end('{}');
    });
    const deadPort = probe.port;
    await probe.close();

    const failure = assertOllamaReachable(`http://127.0.0.1:${deadPort}`);
    await expect(failure).rejects.toBeInstanceOf(PrerequisiteError);
    await expect(failure).rejects.toThrow(/Ollama is not reachable/);
    await expect(failure).rejects.toThrow(`http://127.0.0.1:${deadPort}`);
  });

  it('names Ollama when the endpoint answers non-200', async () => {
    const ollama = await listenOnEphemeralPort((_request, response) => {
      response.writeHead(503);
      response.end('starting');
    });

    try {
      await expect(
        assertOllamaReachable(`http://127.0.0.1:${ollama.port}/`),
      ).rejects.toThrow(ollamaPrerequisiteMessage(`http://127.0.0.1:${ollama.port}`));
    } finally {
      await ollama.close();
    }
  });
});
