import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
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
