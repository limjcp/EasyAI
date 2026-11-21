import { test, expect, type Page } from '@playwright/test';

const baseStatus = () => ({
  status: 'operational',
  generatedAt: new Date().toISOString(),
  staleAfterSeconds: 30,
  workers: { active: 1, total: 1 },
  models: [
    {
      key: 'lfm3',
      revision: '2026-11-01',
      status: 'active',
      activeWorkers: 1,
      p50TtftMs: 840,
    },
  ],
  jobs24h: 42,
  tokens24h: 1200,
  components: {
    gateway: 'operational',
    scheduler: 'operational',
    workerNetwork: 'operational',
  },
});

async function mockStatus(page: Page, payload: unknown, status = 200): Promise<void> {
  await page.route('**/v1/public/status', (route) =>
    route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify(payload),
    }),
  );
}

const servingChip = (page: Page) => page.locator('[data-model-serving] [data-status-chip]');

test('how it works shows both flows and honest limits', async ({ page }) => {
  await page.goto('/how-it-works');
  await expect(page.getByRole('heading', { name: /how a request moves/i })).toBeVisible();
  await expect(page.getByRole('tab', { name: /contribute capacity/i })).toBeVisible();
  await expect(page.getByText('What the network can’t do yet')).toBeVisible();
  await expect(page.getByText('Windows and macOS')).toBeVisible();
  await expect(page.getByText(/macOS DMGs are signed and notarized/i).first()).toBeVisible();
});

test('models marks planned models as planned', async ({ page }) => {
  await mockStatus(page, baseStatus());
  await page.goto('/models');
  await expect(page.getByRole('heading', { name: /models on the network/i })).toBeVisible();
  await expect(page.getByText('LFM3-1.7B')).toBeVisible();
  await expect(page.getByText('Planned').first()).toBeVisible();
  await expect(page.getByText('Qwen3-32B')).toBeVisible();
  await expect(page.getByText('Live now').first()).toBeVisible();
});

test('models serving chip shows serving now for an active lfm3 worker', async ({ page }) => {
  await mockStatus(page, baseStatus());
  await page.goto('/models');

  await expect(servingChip(page)).toHaveAttribute('data-status', 'live');
  await expect(servingChip(page)).toContainText('Serving now');
});

test('models serving chip waits when lfm3 has zero active workers', async ({ page }) => {
  const status = baseStatus();
  status.models[0].activeWorkers = 0;
  await mockStatus(page, status);
  await page.goto('/models');

  await expect(servingChip(page)).toHaveAttribute('data-status', 'delayed');
  await expect(servingChip(page)).toContainText('Waiting for workers');
});

test('models serving chip is unavailable when the status request fails', async ({ page }) => {
  await mockStatus(page, {}, 503);
  await page.goto('/models');

  await expect(servingChip(page)).toHaveAttribute('data-status', 'unknown');
  await expect(servingChip(page)).toContainText('Status unavailable');
});

test('models serving chip is unavailable when the snapshot status is unknown', async ({ page }) => {
  const status = baseStatus();
  status.status = 'unknown';
  await mockStatus(page, status);
  await page.goto('/models');

  await expect(servingChip(page)).toHaveAttribute('data-status', 'unknown');
  await expect(servingChip(page)).toContainText('Status unavailable');
});

test('models serving chip is unavailable when lfm3 is missing from the snapshot', async ({
  page,
}) => {
  const status = baseStatus();
  status.models = [];
  await mockStatus(page, status);
  await page.goto('/models');

  await expect(servingChip(page)).toHaveAttribute('data-status', 'unknown');
  await expect(servingChip(page)).toContainText('Status unavailable');
  await expect(page.getByText('Waiting for workers')).toHaveCount(0);
});

test('models serving chip reports delayed data for a stale snapshot', async ({ page }) => {
  const status = baseStatus();
  status.generatedAt = new Date(Date.now() - 120_000).toISOString();
  await mockStatus(page, status);
  await page.goto('/models');

  await expect(servingChip(page)).toHaveAttribute('data-status', 'delayed');
  await expect(servingChip(page)).toContainText('Data delayed');
  await expect(page.getByText('Serving now')).toHaveCount(0);
});

test('models serving chip refreshes when the tab becomes visible again', async ({ page }) => {
  await mockStatus(page, baseStatus());
  await page.goto('/models');
  await expect(servingChip(page)).toContainText('Serving now');

  await page.unroute('**/v1/public/status');
  const waiting = baseStatus();
  waiting.models[0].activeWorkers = 0;
  await mockStatus(page, waiting);

  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(servingChip(page)).toContainText('Waiting for workers');
});
