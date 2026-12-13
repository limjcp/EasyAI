import { spawn as nodeSpawn, type SpawnOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_RPC_LISTEN_PORT,
  LlamacppBackend,
  OllamaBackend,
  RPC_SPAWN_WAIT_MS,
  RpcBackendHost,
  isAbortError,
  verifyGgufModel,
} from '../src/backend.js';
import { loadConfig } from '../src/config.js';

/**
 * Pipeline backend tests (pipeline-parallel plan, Task 4).
 *
 * Binaries are never downloaded: every child process is a node fixture under
 * `tests/fixtures`, reached through an injected spawn that replaces the
 * operator-installed path with `process.execPath`. The fake llama-server speaks
 * real SSE over real HTTP; the fake rpc-server is a real TCP listener.
 */

const fixtures = path.dirname(
  fileURLToPath(new URL('./fixtures/fake-llama-server.mjs', import.meta.url)),
);
const LLAMA_FIXTURE = path.join(fixtures, 'fake-llama-server.mjs');
const RPC_FIXTURE = path.join(fixtures, 'fake-rpc-server.mjs');

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'easyai-pipeline-test-'));
  tempDirs.push(dir);
  return dir;
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      server.close(() => resolve(address.port));
    });
  });
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

interface SpawnState {
  calls: string[][];
  kills: number;
}

/**
 * Injects the fixture as the child's first argument and records argv plus
 * `kill()` calls. `serverBin` stays `process.execPath`, so the production code
 * path is exercised unchanged.
 */
function fixtureSpawn(
  fixture: string,
  env: Record<string, string> = {},
): { spawnImpl: typeof nodeSpawn; state: SpawnState } {
  const state: SpawnState = { calls: [], kills: 0 };
  const spawnImpl = ((
    file: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => {
    state.calls.push([...args]);
    const child = nodeSpawn(file, [fixture, ...args], {
      ...options,
      env: { ...process.env, ...env },
    });
    const originalKill = child.kill.bind(child);
    child.kill = ((signal?: NodeJS.Signals | number) => {
      state.kills += 1;
      return originalKill(signal as NodeJS.Signals);
    }) as typeof child.kill;
    return child;
  }) as unknown as typeof nodeSpawn;
  return { spawnImpl, state };
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function writeModel(
  dir: string,
  sha: string,
  contents: string,
): Promise<string> {
  const modelPath = path.join(dir, `${sha}.gguf`);
  await writeFile(modelPath, contents);
  return modelPath;
}

describe('pipeline config', () => {
  it('requires RPC_ADVERTISE_ADDR for WORKER_ROLE=rpc', () => {
    expect(() =>
      loadConfig({ ENROLL_TOKEN: 'seed-enroll-test', WORKER_ROLE: 'rpc' }),
    ).toThrow(/RPC_ADVERTISE_ADDR/);

    expect(() =>
      loadConfig({
        ENROLL_TOKEN: 'seed-enroll-test',
        WORKER_ROLE: 'rpc',
        RPC_ADVERTISE_ADDR: '   ',
      }),
    ).toThrow(/RPC_ADVERTISE_ADDR/);

    const config = loadConfig({
      ENROLL_TOKEN: 'seed-enroll-test',
      WORKER_ROLE: 'rpc',
      RPC_ADVERTISE_ADDR: '127.0.0.1:50052',
      GGML_RPC_SERVER_BIN: 'C:\\llama\\ggml-rpc-server.exe',
      LLAMACPP_BUILD: 'b11960',
    });
    expect(config.role).toBe('rpc');
    expect(config.rpcAdvertiseAddr).toBe('127.0.0.1:50052');
    expect(config.rpcServerBin).toBe('C:\\llama\\ggml-rpc-server.exe');
    expect(config.llamacppBuild).toBe('b11960');
    expect(config.rpcPort).toBe(DEFAULT_RPC_LISTEN_PORT);
  });

  it('requires LLAMA_SERVER_BIN and MODEL_DIR for BACKEND=llamacpp', () => {
    expect(() =>
      loadConfig({ ENROLL_TOKEN: 'seed-enroll-test', BACKEND: 'llamacpp' }),
    ).toThrow(/LLAMA_SERVER_BIN/);

    expect(() =>
      loadConfig({
        ENROLL_TOKEN: 'seed-enroll-test',
        BACKEND: 'llamacpp',
        LLAMA_SERVER_BIN: 'C:\\llama\\llama-server.exe',
      }),
    ).toThrow(/MODEL_DIR/);

    const config = loadConfig({
      ENROLL_TOKEN: 'seed-enroll-test',
      BACKEND: 'llamacpp',
      LLAMA_SERVER_BIN: 'C:\\llama\\llama-server.exe',
      MODEL_DIR: 'D:\\models\\gguf',
      LLAMACPP_BUILD: 'b11960',
      WORKER_ROLE: 'front',
      RPC_LISTEN_PORT: '50053',
      RPC_ADVERTISE_ADDR: '10.0.0.5:50053',
    });
    expect(config.backend).toBe('llamacpp');
    expect(config.role).toBe('front');
    expect(config.llamaServerBin).toBe('C:\\llama\\llama-server.exe');
    expect(config.modelDir).toBe(path.resolve('D:\\models\\gguf'));
    expect(config.llamacppBuild).toBe('b11960');
    expect(config.rpcPort).toBe(50053);
    expect(config.rpcAdvertiseAddr).toBe('10.0.0.5:50053');
  });

  it('defaults the worker role to single and rejects unknown roles', () => {
    const config = loadConfig({ ENROLL_TOKEN: 'seed-enroll-test' });
    expect(config.role).toBe('single');

    expect(() =>
      loadConfig({ ENROLL_TOKEN: 'seed-enroll-test', WORKER_ROLE: 'leader' }),
    ).toThrow(/WORKER_ROLE/);
  });

  it('validates RPC_LISTEN_PORT as a TCP port', () => {
    expect(() =>
      loadConfig({
        ENROLL_TOKEN: 'seed-enroll-test',
        RPC_LISTEN_PORT: '70000',
      }),
    ).toThrow(/RPC_LISTEN_PORT/);

    expect(() =>
      loadConfig({
        ENROLL_TOKEN: 'seed-enroll-test',
        RPC_LISTEN_PORT: 'not-a-port',
      }),
    ).toThrow(/RPC_LISTEN_PORT/);
  });
});

describe('LlamacppBackend', () => {
  it('streams whitespace word chunks with contiguous indices from SSE', async () => {
    const dir = await tempDir();
    const modelPath = await writeModel(dir, sha256('model-bytes'), 'model-bytes');
    const argsFile = path.join(dir, 'llama-args.json');
    const bodyFile = path.join(dir, 'llama-body.json');
    const { spawnImpl, state } = fixtureSpawn(LLAMA_FIXTURE, {
      STUB_LLAMA_ARGS_FILE: argsFile,
      STUB_LLAMA_BODY_FILE: bodyFile,
      // Split words across SSE events to prove whitespace accumulation.
      STUB_LLAMA_PIECES: JSON.stringify([
        'Hel',
        'lo from ',
        'the st',
        'ub server',
      ]),
    });

    const backend = new LlamacppBackend({
      serverBin: process.execPath,
      modelDir: dir,
      ggufSha256: sha256('model-bytes'),
      rpcPeers: ['10.0.0.11:50052', '10.0.0.12:50052'],
      spawn: spawnImpl,
    });
    cleanups.push(() => backend.stop());

    await backend.start();

    const spawnedArgs = state.calls[0]!;
    expect(spawnedArgs[0]).toBe('--port');
    expect(Number(spawnedArgs[1])).toBeGreaterThan(0);
    expect(spawnedArgs.slice(2)).toEqual([
      '-m',
      modelPath,
      '-ngl',
      '99',
      '--rpc',
      '10.0.0.11:50052,10.0.0.12:50052',
    ]);

    const tokens: Array<{ token: string; index: number }> = [];
    const controller = new AbortController();
    await backend.generate(
      'alpha beta',
      {
        maxTokens: 10,
        signal: controller.signal,
        // Official defaults, no top_p (chat-template fix, Task 2 step 1e).
        sampling: {
          temperature: 0.1,
          top_k: 50,
          repetitionPenalty: 1.1,
          stop: ['<|im_end|>', '<|im_start|>'],
        },
      },
      (chunk) => tokens.push(chunk),
    );

    expect(tokens).toEqual([
      { token: 'Hello', index: 0 },
      { token: 'from', index: 1 },
      { token: 'the', index: 2 },
      { token: 'stub', index: 3 },
      { token: 'server', index: 4 },
    ]);

    const requestBody = JSON.parse(await readFile(bodyFile, 'utf8')) as {
      prompt?: unknown;
      n_predict?: unknown;
      stream?: unknown;
    };
    // Sampling lands at the top level; `top_p` is omitted entirely when the
    // caller did not supply it (never sent as undefined).
    expect(requestBody).toEqual({
      prompt: 'alpha beta',
      n_predict: 10,
      stream: true,
      temperature: 0.1,
      top_k: 50,
      repeat_penalty: 1.1,
      stop: ['<|im_end|>', '<|im_start|>'],
    });
  });

  it('honors maxTokens', async () => {
    const dir = await tempDir();
    await writeModel(dir, sha256('model-bytes'), 'model-bytes');
    const { spawnImpl } = fixtureSpawn(LLAMA_FIXTURE, {
      STUB_LLAMA_CONTENT: 'one two three four five',
    });
    const backend = new LlamacppBackend({
      serverBin: process.execPath,
      modelDir: dir,
      ggufSha256: sha256('model-bytes'),
      spawn: spawnImpl,
    });
    cleanups.push(() => backend.stop());
    await backend.start();

    const tokens: Array<{ token: string; index: number }> = [];
    await backend.generate(
      'prompt',
      { maxTokens: 2, signal: new AbortController().signal },
      (chunk) => tokens.push(chunk),
    );

    expect(tokens).toEqual([
      { token: 'one', index: 0 },
      { token: 'two', index: 1 },
    ]);
  });

  it('aborts the request and kills the child on signal', async () => {
    const dir = await tempDir();
    await writeModel(dir, sha256('model-bytes'), 'model-bytes');
    const { spawnImpl, state } = fixtureSpawn(LLAMA_FIXTURE, {
      STUB_LLAMA_PIECES: JSON.stringify(['one ', 'two ', 'three ']),
      STUB_LLAMA_DELAY_MS: '150',
      STUB_LLAMA_HOLD: '1',
    });
    const backend = new LlamacppBackend({
      serverBin: process.execPath,
      modelDir: dir,
      ggufSha256: sha256('model-bytes'),
      spawn: spawnImpl,
    });
    cleanups.push(() => backend.stop());
    await backend.start();

    const controller = new AbortController();
    const tokens: string[] = [];
    let firstToken: (() => void) | null = null;
    const sawFirstToken = new Promise<void>((resolve) => {
      firstToken = resolve;
    });

    const generation = backend.generate(
      'prompt',
      { maxTokens: 10, signal: controller.signal },
      (chunk) => {
        tokens.push(chunk.token);
        firstToken?.();
      },
    );

    await sawFirstToken;
    controller.abort();

    const abortError = await generation.catch((error: unknown) => error);
    expect(isAbortError(abortError)).toBe(true);
    expect(tokens.length).toBeLessThan(3);
    expect(state.kills).toBeGreaterThanOrEqual(1);
  });

  it('rejects a GGUF SHA-256 mismatch before spawning', async () => {
    const dir = await tempDir();
    const expected = sha256('expected bytes');
    await writeModel(dir, expected, 'corrupt bytes');
    const { spawnImpl, state } = fixtureSpawn(LLAMA_FIXTURE);

    const backend = new LlamacppBackend({
      serverBin: process.execPath,
      modelDir: dir,
      ggufSha256: expected,
      spawn: spawnImpl,
    });
    cleanups.push(() => backend.stop());

    await expect(backend.start()).rejects.toThrow(/SHA-256 mismatch/);
    expect(state.calls).toHaveLength(0);
    expect(backend.pid).toBeNull();
  });

  it('rejects a missing GGUF before spawning', async () => {
    const dir = await tempDir();
    const { spawnImpl, state } = fixtureSpawn(LLAMA_FIXTURE);

    const backend = new LlamacppBackend({
      serverBin: process.execPath,
      modelDir: dir,
      ggufSha256: sha256('never-written'),
      spawn: spawnImpl,
    });
    cleanups.push(() => backend.stop());

    await expect(backend.start()).rejects.toThrow(/missing/);
    expect(state.calls).toHaveLength(0);
  });

  it('refuses a sha that is not a 64-char hex digest (no path traversal)', async () => {
    const dir = await tempDir();
    const { state } = fixtureSpawn(LLAMA_FIXTURE);

    await expect(
      verifyGgufModel({ modelDir: dir, ggufSha256: '../../escape.gguf' }),
    ).rejects.toThrow(/ggufSha256/);
    expect(state.calls).toHaveLength(0);
  });
});

describe('OllamaBackend (chat-template fix)', () => {
  it('drops `thinking` and <think> blocks, cuts at stop markers, and sends sampling in options', async () => {
    let requestBody: unknown = null;
    const server = createHttpServer((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => {
        body += chunk;
      });
      request.on('end', () => {
        requestBody = JSON.parse(body) as unknown;
        response.writeHead(200, { 'content-type': 'application/x-ndjson' });
        // `thinking` must never become visible text; the response carries a
        // <think> block and a leaked turn after the stop marker.
        response.write(
          `${JSON.stringify({ thinking: 'secret reasoning ', response: '<think>hidden</think>Hel', done: false })}\n`,
        );
        response.write(
          `${JSON.stringify({ response: 'lo world<|im_end|>leak', done: false })}\n`,
        );
        response.end(`${JSON.stringify({ response: '', done: true })}\n`);
      });
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;

    const backend = new OllamaBackend({
      host: `http://127.0.0.1:${String(port)}`,
      model: 'lfm3:latest',
    });
    const tokens: Array<{ token: string; index: number }> = [];
    await backend.generate(
      'prompt',
      {
        maxTokens: 10,
        signal: new AbortController().signal,
        sampling: {
          temperature: 0.1,
          top_k: 50,
          repetitionPenalty: 1.1,
          top_p: 0.9,
          stop: ['<|im_end|>', '<|im_start|>'],
        },
      },
      (chunk) => tokens.push(chunk),
    );

    expect(tokens).toEqual([
      { token: 'Hello', index: 0 },
      { token: 'world', index: 1 },
    ]);
    expect(requestBody).toEqual({
      model: 'lfm3:latest',
      prompt: 'prompt',
      stream: true,
      options: {
        num_predict: 10,
        temperature: 0.1,
        top_k: 50,
        repeat_penalty: 1.1,
        top_p: 0.9,
        stop: ['<|im_end|>', '<|im_start|>'],
      },
    });
  });
});

describe('RpcBackendHost', () => {
  it('spawns without any model file and waits for TCP readiness', async () => {
    const dir = await tempDir();
    const port = await freePort();
    const argsFile = path.join(dir, 'rpc-args.jsonl');
    const { spawnImpl, state } = fixtureSpawn(RPC_FIXTURE, {
      STUB_RPC_ARGS_FILE: argsFile,
    });

    // Only a binary and a port: an RPC backend needs no GGUF (plan ruling).
    const host = new RpcBackendHost({
      serverBin: process.execPath,
      port,
      spawn: spawnImpl,
    });
    cleanups.push(() => host.stop());

    await host.start();
    expect(state.calls[0]).toEqual(['-d', 'CUDA0', '-p', String(port)]);
    expect(state.calls[0]).not.toContain('-m');
    expect(host.pid).not.toBeNull();

    await host.stop();
    expect(state.kills).toBeGreaterThanOrEqual(1);
    expect(host.pid).toBeNull();
  });

  it('retries without -d when the CUDA device is unknown', async () => {
    const dir = await tempDir();
    const port = await freePort();
    const argsFile = path.join(dir, 'rpc-args.jsonl');
    const { spawnImpl } = fixtureSpawn(RPC_FIXTURE, {
      STUB_RPC_ARGS_FILE: argsFile,
      STUB_RPC_UNKNOWN_DEVICE_ONCE: '1',
      STUB_RPC_DEVICE_MARKER: path.join(dir, 'device-failed.marker'),
    });

    const host = new RpcBackendHost({
      serverBin: process.execPath,
      port,
      spawn: spawnImpl,
    });
    cleanups.push(() => host.stop());

    await host.start();

    const calls = (await readFile(argsFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[]);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(['-d', 'CUDA0', '-p', String(port)]);
    // CPU fallback from the spike: the retry is the defined behavior.
    expect(calls[1]).toEqual(['-p', String(port)]);
  });

  it('bounds the TCP-ready wait and kills a backend that never listens', async () => {
    const dir = await tempDir();
    const port = await freePort();
    const { spawnImpl, state } = fixtureSpawn(RPC_FIXTURE, {
      STUB_RPC_NO_LISTEN: '1',
      STUB_RPC_ARGS_FILE: path.join(dir, 'rpc-args.jsonl'),
    });

    const host = new RpcBackendHost({
      serverBin: process.execPath,
      port,
      spawnWaitMs: 300,
      spawn: spawnImpl,
    });
    cleanups.push(() => host.stop());

    const startedAt = Date.now();
    await expect(host.start()).rejects.toThrow(/did not listen/);
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(state.kills).toBeGreaterThanOrEqual(1);
  });

  it('pins the production spawn wait at 30 s', () => {
    expect(RPC_SPAWN_WAIT_MS).toBe(30_000);
    expect(DEFAULT_RPC_LISTEN_PORT).toBe(50_052);
  });
});
