import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';

const logCapture = vi.hoisted(() => {
  const lines: string[] = [];
  return {
    lines,
    stream: {
      write(line: string): void {
        lines.push(line);
      },
    },
  };
});

vi.mock('../src/logger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/logger.js')>();
  return {
    ...actual,
    loggerOptions: {
      level: 'info',
      stream: logCapture.stream,
    } as unknown as (typeof actual)['loggerOptions'],
  };
});

import { buildApp } from '../src/app.js';
import { closeDb, db } from '../src/db/client.js';
import { waitlistEntries } from '../src/db/schema.js';
import { resetWaitlistRateLimit } from '../src/waitlist/rateLimit.js';

const app = buildApp();

beforeEach(() => resetWaitlistRateLimit());
afterAll(async () => { await app.close(); await closeDb(); });

describe('POST /v1/waitlist', () => {
  it('stores a valid request', async () => {
    const email = `waitlist-${Date.now()}@example.com`;
    const res = await app.inject({ method: 'POST', url: '/v1/waitlist', payload: {
      email, audience: 'api', source: '/contribute', consent: true, website: ''
    }});
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    const rows = await db.select().from(waitlistEntries).where(eq(waitlistEntries.email, email));
    expect(rows).toHaveLength(1);
  });

  it('rejects invalid email and missing consent', async () => {
    const bad = await app.inject({ method: 'POST', url: '/v1/waitlist', payload: {
      email: 'nope', audience: 'api', source: '/', consent: true
    }});
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('INVALID_EMAIL');
    const noConsent = await app.inject({ method: 'POST', url: '/v1/waitlist', payload: {
      email: 'ok@example.com', audience: 'api', source: '/', consent: false
    }});
    expect(noConsent.statusCode).toBe(400);
    expect(noConsent.json().error.code).toBe('CONSENT_REQUIRED');
  });

  it('returns CONSENT_REQUIRED when consent is missing', async () => {
    const missing = await app.inject({ method: 'POST', url: '/v1/waitlist', payload: {
      email: `missing-consent-${Date.now()}@example.com`, audience: 'api', source: '/'
    }});
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.code).toBe('CONSENT_REQUIRED');
  });

  it('trims and lowercases email before validation and storage', async () => {
    const local = `padded-${Date.now()}`;
    const res = await app.inject({ method: 'POST', url: '/v1/waitlist', payload: {
      email: `  ${local}@Example.COM  `, audience: 'api', source: '/', consent: true
    }});
    expect(res.statusCode).toBe(200);
    const rows = await db
      .select()
      .from(waitlistEntries)
      .where(eq(waitlistEntries.email, `${local}@example.com`));
    expect(rows).toHaveLength(1);
  });

  it('logs only route, status, and an 8-character email hash', async () => {
    logCapture.lines.length = 0;
    const email = `privacy-${Date.now()}@example.com`;
    const note = 'a private note that must not be logged';
    const gpu = 'a private GPU string that must not be logged';

    const res = await app.inject({ method: 'POST', url: '/v1/waitlist', payload: {
      email, audience: 'contributor', source: '/contribute', consent: true, note, gpu
    }});
    expect(res.statusCode).toBe(200);

    const entries = logCapture.lines.flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
    const accepted = entries.find(
      (entry) =>
        entry.route === 'waitlist' &&
        entry.msg === 'waitlist request accepted',
    );
    expect(accepted).toBeDefined();
    expect(accepted!.status).toBe(200);
    expect(accepted!.emailHash).toMatch(/^[0-9a-f]{8}$/);
    expect(accepted).not.toHaveProperty('email');
    expect(accepted).not.toHaveProperty('note');
    expect(accepted).not.toHaveProperty('gpu');

    const allLogs = logCapture.lines.join('\n');
    expect(allLogs).not.toContain(email);
    expect(allLogs).not.toContain(note);
    expect(allLogs).not.toContain(gpu);
  });

  it('silently accepts the honeypot and stores nothing', async () => {
    const email = `bot-${Date.now()}@example.com`;
    const res = await app.inject({ method: 'POST', url: '/v1/waitlist', payload: {
      email, audience: 'api', source: '/', consent: true, website: 'spam'
    }});
    expect(res.statusCode).toBe(200);
    const rows = await db.select().from(waitlistEntries).where(eq(waitlistEntries.email, email));
    expect(rows).toHaveLength(0);
  });

  it('deduplicates email and audience', async () => {
    const email = `dup-${Date.now()}@example.com`;
    for (let i = 0; i < 2; i++) {
      await app.inject({ method: 'POST', url: '/v1/waitlist', payload: {
        email, audience: 'contributor', source: '/contribute', consent: true
      }});
    }
    const rows = await db.select().from(waitlistEntries).where(eq(waitlistEntries.email, email));
    expect(rows).toHaveLength(1);
  });

  it('rate limits after three requests per hour', async () => {
    const email = `rate-${Date.now()}@example.com`;
    for (let i = 0; i < 3; i++) {
      const res = await app.inject({ method: 'POST', url: '/v1/waitlist', payload: {
        email: `${i}-${email}`, audience: 'api', source: '/', consent: true
      }});
      expect(res.statusCode).toBe(200);
    }
    const limited = await app.inject({ method: 'POST', url: '/v1/waitlist', payload: {
      email: `last-${email}`, audience: 'api', source: '/', consent: true
    }});
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('RATE_LIMITED');
  });
});

describe('GET /v1/public/status', () => {
  it('returns aggregate status without PII', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/public/status' });
    expect([200, 503]).toContain(res.statusCode);
    const body = res.json();
    expect(body).toHaveProperty('status');
    expect(body).toHaveProperty('generatedAt');
    expect(JSON.stringify(body)).not.toMatch(/workerId|email|devicePublicKey/);
  });

  it('returns 503 unknown when status loading fails', async () => {
    const failing = buildApp({ publicSiteDeps: { loadStatus: async () => ({
      httpStatus: 503,
      body: { status: 'unknown', generatedAt: new Date().toISOString(), staleAfterSeconds: 30,
        workers: { active: 0, total: 0 }, models: [], jobs24h: 0, tokens24h: 0, p50TtftMs: null,
        components: { gateway: 'operational', scheduler: 'unknown', workerNetwork: 'unknown' } }
    }) } });
    const res = await failing.inject({ method: 'GET', url: '/v1/public/status' });
    expect(res.statusCode).toBe(503);
    expect(res.json().status).toBe('unknown');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers.etag).toBeUndefined();
    await failing.close();
  });

  it('sets cache headers and honors If-None-Match with 304', async () => {
    const generatedAt = '2026-11-09T12:00:00.000Z';
    const expectedEtag = `W/"${generatedAt}-2-1"`;
    const status = {
      status: 'operational' as const,
      generatedAt,
      staleAfterSeconds: 30 as const,
      workers: { active: 2, total: 5 },
      models: [
        {
          key: 'lfm3',
          revision: 'r1',
          status: 'active' as const,
          activeWorkers: 2,
          p50TtftMs: 840,
        },
      ],
      jobs24h: 7,
      tokens24h: 1_234,
      p50TtftMs: 840,
      components: {
        gateway: 'operational' as const,
        scheduler: 'operational' as const,
        workerNetwork: 'operational' as const,
      },
    };
    const cached = buildApp({
      publicSiteDeps: { loadStatus: async () => ({ httpStatus: 200, body: status }) },
    });
    try {
      const first = await cached.inject({
        method: 'GET',
        url: '/v1/public/status',
      });
      expect(first.statusCode).toBe(200);
      expect(first.headers.etag).toBe(expectedEtag);
      expect(first.headers['cache-control']).toBe(
        'public, max-age=30, stale-while-revalidate=30',
      );

      const second = await cached.inject({
        method: 'GET',
        url: '/v1/public/status',
        headers: { 'if-none-match': expectedEtag },
      });
      expect(second.statusCode).toBe(304);
      expect(second.body).toBe('');
    } finally {
      await cached.close();
    }
  });
});
