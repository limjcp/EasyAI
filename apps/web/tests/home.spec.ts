import { test, expect } from '@playwright/test';

test('home shows both audience paths and no fake live numbers', async ({ page }) => {
  await page.route('**/v1/public/status', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      status: 'degraded', generatedAt: new Date().toISOString(), staleAfterSeconds: 30,
      workers: { active: 0, total: 0 }, models: [], jobs24h: 0, tokens24h: 0,
      components: { gateway: 'operational', scheduler: 'operational', workerNetwork: 'degraded' }
    })
  }));
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /one api/i })).toBeVisible();
  await expect(page.getByText('Check your PC').first()).toBeVisible();
  await expect(
    page.getByRole('main').getByRole('link', { name: 'Request API access' }).first(),
  ).toBeVisible();
  await expect(page.getByText('LIVE · updated')).toBeVisible();
  await expect(page.getByText('0', { exact: true }).first()).toBeVisible();
});

test('status failure shows a dash and delayed label', async ({ page }) => {
  await page.route('**/v1/public/status', route => route.fulfill({ status: 503, body: '{}' }));
  await page.goto('/');
  await expect(page.getByText('Data delayed')).toBeVisible();
  await expect(page.getByText('—').first()).toBeVisible();
});

test('home publishes Organization and WebSite structured data', async ({ page }) => {
  await page.goto('/');
  const script = page.locator('script[type="application/ld+json"]');
  await expect(script).toHaveCount(1);
  const data = JSON.parse((await script.textContent()) ?? '{}') as {
    '@graph'?: Array<Record<string, unknown>>;
  };
  const nodes = data['@graph'] ?? [];
  expect(nodes.map((node) => node['@type'])).toEqual([
    'Organization',
    'WebSite',
  ]);
  expect(nodes.every((node) => node.name === 'EasyAI')).toBe(true);
  const origin = new URL(page.url()).origin;
  expect(
    nodes.every(
      (node) => typeof node.url === 'string' && node.url.startsWith(origin),
    ),
  ).toBe(true);
});

test('status transitions are announced without announcing the ticker', async ({ page }) => {
  await page.route('**/v1/public/status', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      status: 'degraded', generatedAt: new Date().toISOString(), staleAfterSeconds: 30,
      workers: { active: 0, total: 0 }, models: [], jobs24h: 0, tokens24h: 0,
      components: { gateway: 'operational', scheduler: 'operational', workerNetwork: 'degraded' }
    })
  }));
  await page.goto('/');

  const announcer = page.locator('[data-status-announcer]');
  await expect(announcer).toHaveText('Network degraded');

  await page.waitForTimeout(1200);
  await expect(announcer).toHaveText('Network degraded');

  await page.unroute('**/v1/public/status');
  await page.route('**/v1/public/status', route => route.fulfill({ status: 503, body: '{}' }));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(announcer).toHaveText('Network data is delayed');

  await page.unroute('**/v1/public/status');
  await page.route('**/v1/public/status', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      status: 'operational', generatedAt: new Date().toISOString(), staleAfterSeconds: 30,
      workers: { active: 1, total: 1 }, models: [
        { key: 'lfm3', revision: 'r1', status: 'active', activeWorkers: 1, p50TtftMs: 840 }
      ], jobs24h: 1, tokens24h: 10,
      components: { gateway: 'operational', scheduler: 'operational', workerNetwork: 'operational' }
    })
  }));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(announcer).toHaveText('Network live');
});

test('spec-valid optional model and token fields do not cause a delayed state', async ({ page }) => {
  await page.route('**/v1/public/status', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      status: 'operational', generatedAt: new Date().toISOString(), staleAfterSeconds: 30,
      workers: { active: 2, total: 3 }, models: [
        { key: 'lfm3', revision: 'r1', status: 'active', activeWorkers: 2 }
      ], jobs24h: 10, tokens24h: null,
      components: { gateway: 'operational', scheduler: 'operational', workerNetwork: 'operational' }
    })
  }));
  await page.goto('/');

  await expect(page.getByText('LIVE · updated')).toBeVisible();
  await expect(page.getByText('Data delayed')).toHaveCount(0);
  await expect(page.locator('[data-status-value="p50"]')).toHaveText(['—', '—']);
  await expect(page.locator('[data-status-value="workers.active"]')).toHaveText(['2', '2']);
});
