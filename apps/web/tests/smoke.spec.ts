import { test, expect } from '@playwright/test';

test('home renders and header is usable', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('One API');
  await expect(page.getByRole('link', { name: 'Check your PC' }).first()).toBeVisible();
});

test('theme choice persists', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /switch to dark theme/i }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});
