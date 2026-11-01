import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { closeDb, db } from '../src/db/client.js';
import { models } from '../src/db/schema.js';
import { closeRedis } from '../src/redis/client.js';
import {
  createJobsScenario,
  type JobsScenario,
} from './helpers/jobsScenario.js';

/**
 * Public gateway surface added in the final review wave: the active-model
 * catalogue and owner-scoped job status/metrics. Prompt text is never stored,
 * so neither response may echo request content.
 */

afterAll(async () => {
  try {
    await closeRedis();
    await closeDb();
  } catch {
    // Nothing to close when a suite failed before opening a connection.
  }
});

interface JsonResponse {
  statusCode: number;
  json: Record<string, unknown>;
}

async function getWithKey(
  scenario: JobsScenario,
  url: string,
): Promise<JsonResponse> {
  const app = buildApp();
  try {
    const response = await app.inject({
      method: 'GET',
      url,
      headers: { authorization: `Bearer ${scenario.apiKeySecret}` },
    });
    return {
      statusCode: response.statusCode,
      json: response.json() as Record<string, unknown>,
    };
  } finally {
    await app.close();
  }
}

async function createCompletedJob(
  scenario: JobsScenario,
): Promise<string> {
  const app = buildApp();
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${scenario.apiKeySecret}` },
      payload: {
        model: scenario.modelKey,
        messages: [
          { role: 'user', content: 'SECRET-PROMPT-MARKER explain leases.' },
        ],
        max_tokens: 64,
      },
    });
    expect(response.statusCode).toBe(200);
    const jobId = (response.json() as { jobId?: string }).jobId;
    if (!jobId) {
      throw new Error('expected the chat response to include a jobId');
    }
    scenario.trackJob(jobId);
    return jobId;
  } finally {
    await app.close();
  }
}

describe('GET /v1/models', () => {
  it('requires user auth', async () => {
    const app = buildApp();
    try {
      const response = await app.inject({ method: 'GET', url: '/v1/models' });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: { code: 'UNAUTHORIZED' } });
    } finally {
      await app.close();
    }
  });

  it('lists active models only', async () => {
    const scenario = await createJobsScenario();
    const inactiveKey = `${scenario.modelKey}-inactive`;
    try {
      await db.insert(models).values({
        modelKey: inactiveKey,
        revision: 'r1',
        architecture: 'public-test',
        status: 'inactive',
      });

      const response = await getWithKey(scenario, '/v1/models');
      expect(response.statusCode).toBe(200);
      const list = response.json.data as Array<{
        modelKey: string;
        revision: string;
        status: string;
      }>;
      expect(Array.isArray(list)).toBe(true);
      expect(list).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            modelKey: scenario.modelKey,
            revision: 'r1',
          }),
        ]),
      );
      expect(list.some((model) => model.modelKey === inactiveKey)).toBe(false);
      expect(list.every((model) => model.status === 'active')).toBe(true);
    } finally {
      await db.delete(models).where(eq(models.modelKey, inactiveKey));
      await scenario.cleanup();
    }
  });
});

describe('GET /v1/jobs/:id', () => {
  it('returns status and usage counts to the owner only', async () => {
    const owner = await createJobsScenario();
    const stranger = await createJobsScenario();
    try {
      const jobId = await createCompletedJob(owner);

      const mine = await getWithKey(owner, `/v1/jobs/${jobId}`);
      expect(mine.statusCode).toBe(200);
      expect(mine.json).toMatchObject({
        jobId,
        status: 'COMPLETED',
        modelId: owner.modelId,
        usage: { outputTokens: 15 },
      });
      const metrics = mine.json.metrics as {
        total: number;
        counts: Record<string, number>;
      };
      expect(metrics.total).toBeGreaterThanOrEqual(1);
      expect(metrics.counts.job_duration_ms).toBeGreaterThanOrEqual(1);
      expect(metrics.counts.output_tokens).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(mine.json)).not.toContain('SECRET-PROMPT-MARKER');

      const foreign = await getWithKey(stranger, `/v1/jobs/${jobId}`);
      expect(foreign.statusCode).toBe(404);
      expect(foreign.json).toEqual({ error: { code: 'JOB_NOT_FOUND' } });
    } finally {
      await owner.cleanup();
      await stranger.cleanup();
    }
  });

  it('returns 404 for unknown and malformed job ids', async () => {
    const scenario = await createJobsScenario();
    try {
      const unknown = await getWithKey(
        scenario,
        `/v1/jobs/${randomUUID()}`,
      );
      expect(unknown.statusCode).toBe(404);
      expect(unknown.json).toEqual({ error: { code: 'JOB_NOT_FOUND' } });

      const malformed = await getWithKey(scenario, '/v1/jobs/not-a-uuid');
      expect(malformed.statusCode).toBe(404);
      expect(malformed.json).toEqual({ error: { code: 'JOB_NOT_FOUND' } });
    } finally {
      await scenario.cleanup();
    }
  });
});
