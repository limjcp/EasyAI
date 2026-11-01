import { describe, it, expect } from 'vitest';
import { buildApp } from '../src/app.js';
describe('health', () => {
  it('GET /health returns ok', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('GET /metrics returns the error-envelope placeholder', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'GET', url: '/metrics' });
    expect(res.statusCode).toBe(501);
    expect(res.json()).toEqual({
      error: { code: 'NOT_IMPLEMENTED', message: expect.any(String) },
    });
  });
});
