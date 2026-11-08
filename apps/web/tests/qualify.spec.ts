import { test, expect } from '@playwright/test';

test('qualification shows a result or a manual path', async ({ page }) => {
  await page.goto('/contribute#qualify');
  await page.getByRole('button', { name: /start the check/i }).click();
  await expect(page.getByRole('heading', { name: /your result/i })).toBeVisible({ timeout: 25000 });
  await expect(page.getByText(/estimated/i).first()).toBeVisible();
});

test('unsupported browser has a manual route', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'gpu', { value: undefined });
    Object.defineProperty(navigator, 'hardwareConcurrency', { value: 0 });
  });
  await page.goto('/contribute#qualify');
  await page.getByRole('button', { name: /start the check/i }).click();
  await expect(page.getByText(/couldn’t finish|enter specs manually/i).first()).toBeVisible({
    timeout: 25000,
  });
});

test('cancel returns to pre-flight and says nothing was uploaded', async ({ page }) => {
  await page.goto('/contribute#qualify');
  await page.getByRole('button', { name: /start the check/i }).click();
  await page.getByRole('button', { name: /^cancel$/i }).click();
  const notice = page.locator('[data-qualify-notice]');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('Nothing was uploaded.');
});
