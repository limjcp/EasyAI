import { desc, eq } from 'drizzle-orm';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import {
  consumeRateLimit,
  CONTEXT_LIMIT_TOKENS,
  resetRateLimit,
  RATE_LIMIT_PER_MINUTE,
} from '../src/routes/chat.js';
import { closeDb, db } from '../src/db/client.js';
import { apiKeys, inferenceJobs } from '../src/db/schema.js';
import { MockExecutor } from '../src/jobs/mockExecutor.js';
import { formatChunk, formatDone, formatError } from '../src/gateway/sse.js';
import { closeRedis } from '../src/redis/client.js';
import {
  createJobsScenario,
  type JobsScenario,
} from './helpers/jobsScenario.js';

/**
 * Task 8 gateway contract: OpenAI-compatible JSON for `stream:false` and SSE
 * (`data: {chunk}` + `data: [DONE]`) for `stream:true`. Every request flows
 * through the Task 7 jobs service, so these tests also assert durable
 * completion and mid-stream failure accounting.
 */

afterAll(async () => {
  try {
    await closeRedis();
    await closeDb();
  } catch {
    // Nothing to close when a suite failed before opening a connection.
  }
});

interface InjectedResponse {
  statusCode: number;
  headers: Record<string, string | string[] | number | undefined>;
  body: string;
  json: Record<string, unknown>;
}

async function postChat(
  scenario: JobsScenario,
  payload: Record<string, unknown>,
): Promise<InjectedResponse> {
  const app = buildApp();
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${scenario.apiKeySecret}` },
      payload,
    });
    const contentType = String(response.headers['content-type'] ?? '');
    return {
      statusCode: response.statusCode,
      headers: response.headers,
      body: response.body,
      json: contentType.includes('application/json')
        ? (response.json() as Record<string, unknown>)
        : {},
    };
  } finally {
    await app.close();
  }
}

async function latestJob(scenario: JobsScenario) {
  const [row] = await db
    .select()
    .from(inferenceJobs)
    .where(eq(inferenceJobs.userId, scenario.userId))
    .orderBy(desc(inferenceJobs.createdAt))
    .limit(1);
  if (!row) {
    throw new Error('expected the request to create a job');
  }
  scenario.trackJob(row.id);
  return row;
}

function sseEvents(body: string): string[] {
  return body
    .split('\n\n')
    .map((event) => event.trim())
    .filter((event) => event.length > 0);
}

function dataPayload(event: string): string {
  expect(event.startsWith('data: ')).toBe(true);
  return event.slice('data: '.length);
}

const requestBody = (scenario: JobsScenario) => ({
  model: scenario.modelKey,
  messages: [
    { role: 'user', content: 'Describe why a lease must expire quickly.' },
  ],
  max_tokens: 64,
});

describe('gateway SSE formatting', () => {
  it('formats chunks, the done sentinel, and errors as SSE events', () => {
    const chunk = formatChunk({
      id: 'chatcmpl-test',
      created: 1_700_000_000,
      model: 'm27',
      content: 'hello',
      index: 0,
    });
    expect(chunk.endsWith('\n\n')).toBe(true);

    const payload = JSON.parse(dataPayload(chunk.trimEnd())) as {
      id: string;
      object: string;
      created: number;
      model: string;
      choices: Array<{ index: number; delta: { content: string } }>;
    };
    expect(payload).toMatchObject({
      id: 'chatcmpl-test',
      object: 'chat.completion.chunk',
      created: 1_700_000_000,
      model: 'm27',
      choices: [{ index: 0, delta: { content: 'hello' } }],
    });

    expect(formatDone()).toBe('data: [DONE]\n\n');

    const error = JSON.parse(
      dataPayload(formatError('INTERNAL', 'execution failed').trimEnd()),
    ) as { error: { code: string; message: string } };
    expect(error).toEqual({
      error: { code: 'INTERNAL', message: 'execution failed' },
    });
  });
});

describe('POST /v1/chat/completions', () => {
  it('streams OpenAI chunk events and terminates with [DONE]', async () => {
    const scenario = await createJobsScenario();
    try {
      const response = await postChat(scenario, {
        ...requestBody(scenario),
        stream: true,
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toMatch(/text\/event-stream/);
      expect(response.headers['cache-control']).toBe('no-cache');
      expect(response.headers['connection']).toBe('keep-alive');
      expect(response.headers['x-accel-buffering']).toBe('no');
      expect(response.headers['x-ratelimit-remaining']).toBe('59');

      const job = await latestJob(scenario);

      const events = sseEvents(response.body);
      expect(events.length).toBeGreaterThan(1);
      expect(events.at(-1)).toBe('data: [DONE]');

      const chunks = events.slice(0, -1).map((event) => {
        return JSON.parse(dataPayload(event)) as {
          id: string;
          object: string;
          created: number;
          model: string;
          choices: Array<{
            index: number;
            delta: { content: string };
          }>;
        };
      });
      expect(chunks).toHaveLength(15);
      for (const chunk of chunks) {
        expect(chunk.object).toBe('chat.completion.chunk');
        expect(chunk.id).toMatch(/^chatcmpl-/);
        expect(chunk.created).toEqual(expect.any(Number));
        expect(chunk.model).toBe(scenario.modelKey);
        expect(chunk.choices[0]?.index).toBe(0);
        expect(chunk.choices[0]?.delta.content).toEqual(expect.any(String));
      }

      const words = chunks.map((chunk) => chunk.choices[0]!.delta.content);
      expect(words.join('')).toBe(
        'Hello from the mock executor Hello from the mock executor Hello from the mock executor',
      );

      expect(job.status).toBe('COMPLETED');
    } finally {
      await scenario.cleanup();
    }
  });

  it('keeps the non-streaming OpenAI envelope and legacy fields', async () => {
    const scenario = await createJobsScenario();
    try {
      const response = await postChat(scenario, requestBody(scenario));

      expect(response.statusCode).toBe(200);
      expect(response.headers['x-ratelimit-remaining']).toBe('59');

      const body = response.json as {
        id: string;
        object: string;
        created: number;
        model: string;
        choices: Array<{
          message: { role: string; content: string };
          index: number;
          finish_reason: string;
        }>;
        usage: {
          prompt_tokens: number;
          completion_tokens: number;
          total_tokens: number;
        };
        jobId: string;
        status: string;
        output: string;
      };

      expect(body.object).toBe('chat.completion');
      expect(body.id).toBe(`chatcmpl-${body.jobId}`);
      expect(body.created).toEqual(expect.any(Number));
      expect(body.model).toBe(scenario.modelKey);
      expect(body.choices).toHaveLength(1);
      expect(body.choices[0]?.index).toBe(0);
      expect(body.choices[0]?.finish_reason).toBe('stop');
      expect(body.choices[0]?.message.role).toBe('assistant');
      expect(body.choices[0]?.message.content).toBe(body.output);
      expect(body.choices[0]?.message.content.split(/\s+/).length).toBe(15);
      expect(body.status).toBe('completed');
      expect(body.usage.prompt_tokens).toBeGreaterThan(0);
      expect(body.usage.completion_tokens).toBe(15);
      expect(body.usage.total_tokens).toBe(
        body.usage.prompt_tokens + body.usage.completion_tokens,
      );

      const job = await latestJob(scenario);
      expect(job.id).toBe(body.jobId);
      expect(job.status).toBe('COMPLETED');
    } finally {
      await scenario.cleanup();
    }
  });

  it('accepts extreme sampling fields and clamps them silently instead of rejecting', async () => {
    const scenario = await createJobsScenario();
    try {
      const response = await postChat(scenario, {
        ...requestBody(scenario),
        temperature: 99,
        top_p: 0,
        top_k: 999,
        repetition_penalty: 9,
        stop: Array.from({ length: 20 }, (_unused, index) => `stop-${index}`),
      });

      expect(response.statusCode).toBe(200);
      expect(response.json.status).toBe('completed');

      const job = await latestJob(scenario);
      expect(job.status).toBe('COMPLETED');
    } finally {
      await scenario.cleanup();
    }
  });

  it('reports an SSE error event when execution fails mid-stream', async () => {
    const scenario = await createJobsScenario();
    const spy = vi
      .spyOn(MockExecutor.prototype, 'streamTokens')
      .mockImplementation(async function* () {
        yield { token: 'partial', index: 0 };
        throw new Error('executor exploded');
      });

    try {
      const response = await postChat(scenario, {
        ...requestBody(scenario),
        stream: true,
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toMatch(/text\/event-stream/);

      const job = await latestJob(scenario);

      const events = sseEvents(response.body);
      const firstChunk = JSON.parse(dataPayload(events[0]!)) as {
        object: string;
        choices: Array<{ delta: { content: string } }>;
      };
      expect(firstChunk.object).toBe('chat.completion.chunk');
      expect(firstChunk.choices[0]?.delta.content).toBe('partial');
      const last = JSON.parse(dataPayload(events.at(-1)!)) as {
        error: { code: string; message: string };
      };
      expect(last.error).toEqual({
        code: 'INTERNAL',
        message: 'execution failed',
      });
      expect(response.body).not.toContain('data: [DONE]');

      expect(job.status).toBe('FAILED');
      expect(job.failureCode).toBe('INTERNAL');
    } finally {
      spy.mockRestore();
      await scenario.cleanup();
    }
  });

  it('returns a JSON HTTP error when streaming cannot be submitted', async () => {
    const scenario = await createJobsScenario({ workerCount: 0 });
    try {
      const response = await postChat(scenario, {
        ...requestBody(scenario),
        stream: true,
      });

      expect(response.statusCode).toBe(503);
      expect(response.headers['content-type']).toMatch(/application\/json/);
      expect((response.json.error as { code?: string }).code).toBe(
        'NO_CAPACITY',
      );
      expect(response.body).not.toContain('data:');
    } finally {
      await scenario.cleanup();
    }
  });

  it('rejects oversized messages with 413 CONTEXT_LIMIT before creating a job', async () => {
    const scenario = await createJobsScenario();
    try {
      const response = await postChat(scenario, {
        ...requestBody(scenario),
        messages: [
          {
            role: 'user',
            content: 'x'.repeat((CONTEXT_LIMIT_TOKENS + 1) * 4),
          },
        ],
      });

      expect(response.statusCode).toBe(413);
      expect((response.json.error as { code?: string }).code).toBe(
        'CONTEXT_LIMIT',
      );

      const jobs = await db
        .select({ id: inferenceJobs.id })
        .from(inferenceJobs)
        .where(eq(inferenceJobs.userId, scenario.userId));
      expect(jobs).toHaveLength(0);
    } finally {
      await scenario.cleanup();
    }
  });

  it('rejects an oversized stream request with a JSON 413 before SSE starts', async () => {
    const scenario = await createJobsScenario();
    try {
      const response = await postChat(scenario, {
        ...requestBody(scenario),
        stream: true,
        messages: [
          {
            role: 'user',
            content: 'x'.repeat((CONTEXT_LIMIT_TOKENS + 1) * 4),
          },
        ],
      });

      expect(response.statusCode).toBe(413);
      expect(response.headers['content-type']).toMatch(/application\/json/);
      expect((response.json.error as { code?: string }).code).toBe(
        'CONTEXT_LIMIT',
      );
      expect(response.body).not.toContain('data:');
    } finally {
      await scenario.cleanup();
    }
  });

  it('rejects an invalid stream flag with 400', async () => {
    const scenario = await createJobsScenario();
    try {
      const response = await postChat(scenario, {
        ...requestBody(scenario),
        stream: 'yes',
      });

      expect(response.statusCode).toBe(400);
      expect((response.json.error as { code?: string }).code).toBe(
        'VALIDATION_FAILED',
      );
    } finally {
      await scenario.cleanup();
    }
  });

  it('returns 401 without an API key', async () => {
    const app = buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        payload: {
          model: 'm27',
          messages: [{ role: 'user', content: 'hi' }],
        },
      });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: { code: 'UNAUTHORIZED' } });
    } finally {
      await app.close();
    }
  });

  it('rate-limits per API key with 429 RATE_LIMITED', async () => {
    const scenario = await createJobsScenario({ workerCount: 0 });
    resetRateLimit();
    try {
      const [key] = await db
        .select()
        .from(apiKeys)
        .where(eq(apiKeys.userId, scenario.userId))
        .limit(1);
      if (!key) {
        throw new Error('expected an API key');
      }

      for (let index = 0; index < RATE_LIMIT_PER_MINUTE; index += 1) {
        expect(consumeRateLimit(key.id).allowed).toBe(true);
      }

      const response = await postChat(scenario, requestBody(scenario));
      expect(response.statusCode).toBe(429);
      expect(response.headers['x-ratelimit-remaining']).toBe('0');
      expect((response.json.error as { code?: string }).code).toBe(
        'RATE_LIMITED',
      );

      const jobs = await db
        .select({ id: inferenceJobs.id })
        .from(inferenceJobs)
        .where(eq(inferenceJobs.userId, scenario.userId));
      expect(jobs).toHaveLength(0);
    } finally {
      resetRateLimit();
      await scenario.cleanup();
    }
  });
});
