import { test, expect } from '@playwright/test';

test('status shows delayed data on failure and never fake green', async ({ page }) => {
  await page.route('**/v1/public/status', route => route.fulfill({ status: 503, body: '{}' }));
  await page.goto('/status');
  await expect(page.getByText(/data delayed/i)).toBeVisible();
  await expect(page.getByText(/all systems operational/i)).toHaveCount(0);
});
