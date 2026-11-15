import { test, expect, type Page } from '@playwright/test';

const statusPayload = () => ({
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

const globalChips = (page: Page) =>
  page.locator('[data-status-chip][data-global-status]');

async function mockStatus(page: Page, payload: unknown, status = 200): Promise<void> {
  await page.route('**/v1/public/status', (route) =>
    route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify(payload),
    }),
  );
}

async function chipStates(page: Page): Promise<Array<string | undefined>> {
  return globalChips(page).evaluateAll((chips) =>
    chips.map((chip) => (chip as HTMLElement).dataset.status),
  );
}

test('status shows delayed data on failure and never fake green', async ({ page }) => {
  await mockStatus(page, {}, 503);
  await page.goto('/status');
  await expect(page.getByText(/data delayed/i)).toBeVisible();
  await expect(page.getByText(/all systems operational/i)).toHaveCount(0);
});

test('operational status updates the banner, header, mobile menu, and footer chips from one request', async ({
  page,
}) => {
  let requests = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/v1/public/status') requests += 1;
  });

  await page.setViewportSize({ width: 360, height: 800 });
  await mockStatus(page, statusPayload());
  await page.goto('/status');

  await expect(page.locator('[data-status-banner-label]')).toHaveText(
    'All systems operational',
  );
  await expect(globalChips(page)).toHaveCount(4);
  await expect(globalChips(page)).toHaveText([
    'Operational',
    'Operational',
    'Operational',
    'Operational',
  ]);
  expect(await chipStates(page)).toEqual(['live', 'live', 'live', 'live']);

  await page.getByRole('button', { name: 'Open menu', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('[data-status-chip][data-global-status]')).toHaveText([
    'Operational',
    'Operational',
  ]);

  expect(requests).toBe(1);
});

test('non-status page chips update from the same snapshot as the page', async ({
  page,
}) => {
  let requests = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/v1/public/status') requests += 1;
  });

  await mockStatus(page, statusPayload());
  await page.goto('/models');

  await expect(
    page.locator('[data-model-serving] [data-status-chip]'),
  ).toContainText('Serving now');
  await expect(globalChips(page)).toHaveText([
    'Operational',
    'Operational',
    'Operational',
    'Operational',
  ]);
  expect(await chipStates(page)).toEqual(['live', 'live', 'live', 'live']);
  expect(requests).toBe(1);
});

test('failed status request leaves every global chip unavailable', async ({ page }) => {
  await mockStatus(page, {}, 503);
  await page.goto('/models');

  await expect(
    page.locator('[data-model-serving] [data-status-chip]'),
  ).toContainText('Status unavailable');
  await expect(globalChips(page)).toHaveText([
    'Status unavailable',
    'Status unavailable',
    'Status unavailable',
    'Status unavailable',
  ]);
  expect(await chipStates(page)).toEqual(['unknown', 'unknown', 'unknown', 'unknown']);
  await expect(page.getByText(/serving now/i)).toHaveCount(0);
});

test('zero active workers is Degraded in the banner and chips, never green', async ({
  page,
}) => {
  const payload = statusPayload();
  payload.workers.active = 0;
  payload.models = [];

  await mockStatus(page, payload);
  await page.goto('/status');

  await expect(page.locator('[data-status-banner-label]')).toHaveText('Degraded');
  await expect(globalChips(page)).toHaveText([
    'Degraded',
    'Degraded',
    'Degraded',
    'Degraded',
  ]);
  expect(await chipStates(page)).toEqual([
    'limited',
    'limited',
    'limited',
    'limited',
  ]);
  await expect(page.getByText(/all systems operational/i)).toHaveCount(0);
});

test('home surfaces stay degraded with zero workers', async ({ page }) => {
  const payload = statusPayload();
  payload.workers.active = 0;
  payload.models = [];

  await mockStatus(page, payload);
  await page.goto('/');

  await expect(page.locator('[data-status-root]')).toHaveAttribute(
    'data-status',
    'degraded',
  );
  await expect(globalChips(page)).toHaveText([
    'Degraded',
    'Degraded',
    'Degraded',
    'Degraded',
  ]);
  await expect(page.getByText(/all systems operational/i)).toHaveCount(0);
});

test('status shows a quiet API access link and the p50 population', async ({
  page,
}) => {
  await mockStatus(page, statusPayload());
  await page.goto('/status');

  const introLink = page
    .locator('.status-intro')
    .getByRole('link', { name: /request API access/i });
  await expect(introLink).toHaveAttribute('href', '/contribute#invite');

  const p50Stat = page
    .locator('.status-stat')
    .filter({ hasText: 'p50 first token' });
  await expect(p50Stat).toContainText('median across user jobs, 24h');
});
