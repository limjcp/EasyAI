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
  await expect(page.getByText('Request API access').first()).toBeVisible();
  await expect(page.getByText('LIVE · updated')).toBeVisible();
  await expect(page.getByText('0', { exact: true }).first()).toBeVisible();
});

test('status failure shows a dash and delayed label', async ({ page }) => {
  await page.route('**/v1/public/status', route => route.fulfill({ status: 503, body: '{}' }));
  await page.goto('/');
  await expect(page.getByText('Data delayed')).toBeVisible();
  await expect(page.getByText('—').first()).toBeVisible();
});
